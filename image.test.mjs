import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_AUTH, FAKE_CLI } from "./fixtures/test-env.mjs";
import { apply, boundaryHash, catalogFingerprint, conversationKey, readSettings } from "./index.js";

/**
 * The image/vision forwarding side of the 妙手 bridge.
 *
 * DSH passes image blocks to `stream()` only for a vision route (the model's
 * `inputModalities` includes `image`); the bridge must forward those blocks
 * to the CLI's `agent.start` as `image_url` entries (data: URLs, detail
 * "auto"), resolve the bytes through the host's attachments store, skip
 * `offloaded` blocks (they are already text handles in the prompt), degrade
 * silently to the `[image: …]` handle on any read failure, and price images
 * for the host's token meter on a vision route.
 *
 * Module-level mount like native-toolcall.test.mjs: `apply(ctx, config)` with
 * a fake attachments store on `ctx.get("attachments")` and a mocked
 * `server.request` that captures the `agent.start` body — no spawn, no CLI.
 */

// The mount below never spawns the CLI — `server.request` is mocked — but the
// adapter still resolves and platform-checks a CLI, and reads a login, *before*
// the stream starts. `fixtures/test-env.mjs` supplies both so the suite stays
// independent of an installed 妙手 (see that module for why the repo copy of
// `packages/cli-win32-x64/bin/catpaw-cli.exe` cannot stand in as-is).

// [1,2,3] → "AQID" in base64.
const IMAGE_BYTES = new Uint8Array([1, 2, 3]);
const EXPECTED_B64 = Buffer.from(IMAGE_BYTES).toString("base64");

// A custom row in the plugin config's `models` list (ID 999 is not in the
// static table, so it exercises the config-level `supportImage` path; the
// static table now also pins `supportImage: true` on its 7 VLM rows).
const VLM_ROW = {
  id: "999",
  name: "VLM",
  contextWindow: 1024000,
  maxTokens: 32768,
  params: ["context"],
  rate: 0,
  supportImage: true,
};
const TEXT_ROW = { ...VLM_ROW, name: "TXT", supportImage: false };

function imageBlock({ attachmentId = "att-1", offloaded = false, attachment } = {}) {
  return {
    type: "image",
    attachment:
      attachment ?? {
        attachmentId,
        mediaType: "image/png",
        width: 800,
        height: 600,
        name: "diagram.png",
        bytes: 12,
      },
    ...(offloaded ? { offloaded: true } : {}),
  };
}

// A clean, text-only CLI turn: the adapter must finish with kind "stop".
const DONE_EVENTS = [
  { type: "model_chunk", data: { content: "看图了。" } },
  { type: "agent_end", data: { reason: "completed" } },
];

/**
 * Mount the plugin with a fake attachments store. `readImage` /
 * `readImageRequest` receive the attachment reference (the latter plus the
 * projection target the bridge chose); omit both for the no-store case.
 * `extraConfig` merges over the base config (e.g. a text-only `models` row).
 */
function mountStream(t, events, { readImage, readImageRequest, extraConfig = {} } = {}) {
  let adapter = null;
  const disposers = [];
  const store =
    typeof readImage === "function" || typeof readImageRequest === "function"
      ? {
          ...(typeof readImage === "function"
            ? { readImage: (ref, signal) => readImage(ref, signal) }
            : {}),
          ...(typeof readImageRequest === "function"
            ? { readImageRequest: (ref, target, signal) => readImageRequest(ref, target, signal) }
            : {}),
        }
      : undefined;
  const ctx = {
    llm: { registerAdapter: (_providers, instance) => (adapter = instance) },
    tools: { register: () => {} },
    effect: (factory) => disposers.push(factory()),
    get: (name) => (name === "attachments" ? store : undefined),
  };
  const config = { cliPath: FAKE_CLI, authPath: FAKE_AUTH, debug: false, models: [VLM_ROW], ...extraConfig };
  apply(ctx, config);
  t.after(() => disposers.forEach((fn) => fn?.()));
  let startParams = null;
  t.mock.method(adapter.server, "request", async (method, params) => {
    if (method === "agent.start") startParams = params;
    return new Response(
      events.map((event) => `data: ${JSON.stringify({ event })}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  return {
    adapter,
    config,
    agentStart: () => startParams,
  };
}

async function run(adapter, options) {
  const chunks = [];
  for await (const chunk of adapter.stream(options)) chunks.push(chunk);
  return chunks;
}

const finishOf = (chunks) => chunks.find((c) => c.type === "finish");

function runOptions(extra = {}) {
  return {
    provider: "catpaw",
    model: "999",
    messages: [{ role: "user", content: [{ type: "text", text: "看看这张图" }, imageBlock()] }],
    system: "",
    ...extra,
  };
}

test("a vision route forwards an image block as an image_url entry alongside the text", async (t) => {
  const { adapter, agentStart } = mountStream(t, DONE_EVENTS, {
    readImage: async () => ({ data: IMAGE_BYTES }),
  });
  const chunks = await run(adapter, runOptions());
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" }, "the stream finishes normally");
  const content = agentStart().content;
  assert.equal(content.length, 2, "text block plus exactly one image block");
  assert.equal(content[0].type, "text");
  assert.deepEqual(content[1], {
    type: "image_url",
    imageUrl: { url: `data:image/png;base64,${EXPECTED_B64}`, detail: "auto" },
  });
});

test("an offloaded image is NOT re-sent as image_url (the host already wrote its text handle)", async (t) => {
  // Text-only route: the host offloaded the image into the prompt as a
  // `[image: …]` handle and marks the block `offloaded`. Forwarding it as a
  // data: URL again would double-bill the image tokens.
  let readCalls = 0;
  const { adapter, agentStart } = mountStream(t, DONE_EVENTS, {
    readImage: async () => {
      readCalls += 1;
      return { data: IMAGE_BYTES };
    },
    extraConfig: { models: [TEXT_ROW] },
  });
  const chunks = await run(
    adapter,
    runOptions({
      model: "999",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "看看这张图" }, imageBlock({ offloaded: true })],
        },
      ],
    }),
  );
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  const content = agentStart().content;
  assert.equal(content.length, 1, "no image_url entry: the offloaded block stays a text handle");
  assert.equal(content[0].type, "text");
  assert.match(content[0].text, /\[image: diagram\.png\]/, "the prompt carries the text handle");
  assert.equal(readCalls, 0, "an offloaded block is never read from the store");
});

test("a vision route also keeps offloaded images out of the request", async (t) => {
  let readCalls = 0;
  const { adapter, agentStart } = mountStream(t, DONE_EVENTS, {
    readImage: async () => {
      readCalls += 1;
      return { data: IMAGE_BYTES };
    },
  });
  const chunks = await run(
    adapter,
    runOptions({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "看看这张图" },
            imageBlock(),
            imageBlock({ attachmentId: "att-2", offloaded: true }),
          ],
        },
      ],
    }),
  );
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  const content = agentStart().content;
  assert.equal(content.length, 2, "the live image goes out, the offloaded one does not");
  assert.deepEqual(content[1].imageUrl.url, `data:image/png;base64,${EXPECTED_B64}`);
  assert.equal(readCalls, 1, "only the non-offloaded attachment is read");
});

test("a throwing readImage degrades to the text handle: no image_url, no crash, stream finishes", async (t) => {
  const { adapter, agentStart } = mountStream(t, DONE_EVENTS, {
    readImage: async () => {
      throw new Error("attachment store is on fire");
    },
  });
  const chunks = await run(adapter, runOptions());
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" }, "the turn still finishes");
  const content = agentStart().content;
  assert.equal(content.length, 1, "the failed read drops the image block");
  assert.equal(content[0].type, "text");
  assert.match(content[0].text, /\[image: diagram\.png\]/, "the text handle still names the image");  assert.match(
    adapter.server.lastCall.detail,
    /图像未转发（附件读取失败）：diagram\.png/,
    "a broken read is reported on the doctor line, not swallowed",
  );
});

test("no attachments store: the image is skipped, the turn still finishes", async (t) => {
  const { adapter, agentStart } = mountStream(t, DONE_EVENTS); // no readImage → no store
  const chunks = await run(adapter, runOptions());
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  assert.equal(agentStart().content.length, 1, "nothing to read → text-only content, identical to today");
  assert.doesNotMatch(String(adapter.server.lastCall?.detail ?? ""), /图像未转发/, "no store is not a failed read");
});

test("an empty readImage payload is treated as a failed read", async (t) => {
  const { adapter, agentStart } = mountStream(t, DONE_EVENTS, {
    readImage: async () => ({ data: new Uint8Array(0) }),
  });
  const chunks = await run(adapter, runOptions());
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  assert.equal(agentStart().content.length, 1, "zero bytes → skipped, not a broken image_url");  assert.match(adapter.server.lastCall.detail, /图像未转发（附件读取失败）/);
});

test("a delta turn forwards only the NEW images (the old ones live in the CLI conversation)", async (t) => {
  // Pre-seed the on-disk conversation index so `planContinuity` answers
  // "delta": turn 1 sent one message (with an image), this call adds a
  // second message with its own image. Only the second image may reach the
  // CLI — the first one is already in the CLI's stored conversation.
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-image-delta-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const extraConfig = {
    conversationContinuity: true,
    conversationIndexPath: join(dir, "conversations.json"),
  };
  const options = runOptions({
    sessionId: "sess-delta",
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "旧问题" }, imageBlock({ attachmentId: "att-old" })],
      },
      {
        role: "user",
        content: [{ type: "text", text: "新图片" }, imageBlock({ attachmentId: "att-new" })],
      },
    ],
  });
  const settings = readSettings({
    cliPath: "",
    authPath: "",
    debug: false,
    models: [VLM_ROW],
    ...extraConfig,
  });
  const key = conversationKey({
    uid: "", // no auth file in the test → the bridge keys on an empty uid
    sessionId: options.sessionId,
    model: options.model,
    permissionMode: settings.permissionMode,
    directory: process.cwd(), // the fake ctx has no workingDirectory service
  });
  writeFileSync(
    settings.conversationIndexPath,
    JSON.stringify({
      entries: {
        [key]: {
          key,
          conversationId: "conv-delta",
          sentCount: 1,
          boundaryHash: boundaryHash(options.messages, 1),
          catalogHash: catalogFingerprint(options, settings),
          ok: true,
          at: Date.now(),
        },
      },
    }),
  );

  const readCalls = [];
  const { adapter, agentStart } = mountStream(t, DONE_EVENTS, {
    readImage: async (ref) => {
      readCalls.push(ref.attachmentId);
      return { data: Buffer.from(`PIXEL-${ref.attachmentId}`) };
    },
    extraConfig,
  });
  const chunks = await run(adapter, options);
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  const body = agentStart();
  assert.equal(body.conversationId, "conv-delta", "the delta continues the stored CLI conversation");
  assert.deepEqual(readCalls, ["att-new"], "only the NEW image is read from the store");
  const content = body.content;
  assert.equal(content.length, 2);
  assert.equal(content[0].type, "text");
  assert.deepEqual(content[1], {
    type: "image_url",
    imageUrl: {
      url: "data:image/png;base64," + Buffer.from("PIXEL-att-new").toString("base64"),
      detail: "auto",
    },
  });
});

test("resolveModel/listModels advertise inputModalities from the row's supportImage", async (t) => {
  const { adapter } = mountStream(t, DONE_EVENTS);
  const resolved = await adapter.resolveModel("catpaw", "999");
  assert.deepEqual(resolved.inputModalities, ["text", "image"]);
  const rows = await adapter.listModels("catpaw");
  const vlm = rows.find((row) => row.id === "999");
  assert.ok(vlm, "the free VLM row stays visible under the default hidePaid rule");
  assert.deepEqual(vlm.inputModalities, ["text", "image"]);
});

test("a row without supportImage stays text-only in resolveModel/listModels", async (t) => {
  const { adapter } = mountStream(t, DONE_EVENTS, { extraConfig: { models: [TEXT_ROW] } });
  assert.deepEqual((await adapter.resolveModel("catpaw", "999")).inputModalities, ["text"]);
  const rows = await adapter.listModels("catpaw");
  assert.deepEqual(rows.find((row) => row.id === "999").inputModalities, ["text"]);
  // An id with no configured row resolves to a plain entry: text-only.
  assert.deepEqual((await adapter.resolveModel("catpaw", "7777")).inputModalities, ["text"]);
});

test("imageRequestPricing prices each image at 2000 visual tokens on a vision route", async (t) => {
  const { adapter } = mountStream(t, DONE_EVENTS);
  const pricing = adapter.imageRequestPricing("catpaw", "999");
  assert.ok(pricing, "a vision route answers with a priceImages");
  assert.deepEqual(
    pricing.priceImages([imageBlock(), { type: "image", offloaded: true }, { type: "image" }]),
    [
      { visualTokens: 2000, text: "" },
      { visualTokens: 0, text: "" }, // offloaded: already a text handle, free
      { visualTokens: 2000, text: "" },
    ],
    "index-aligned with the input blocks");
  assert.deepEqual(pricing.priceImages([]), [], "an empty image list prices to nothing");
  assert.equal(
    adapter.imageRequestPricing("catpaw", "7777"),
    undefined,
    "an unknown model stays text-only → the host's fixed heuristic",
  );
});

test("imageRequestPricing stays undefined for text-only routes", async (t) => {
  const { adapter } = mountStream(t, DONE_EVENTS, { extraConfig: { models: [TEXT_ROW] } });
  assert.equal(adapter.imageRequestPricing("catpaw", "999"), undefined);
});

/**
 * The gateway 413 guard: the round body must stay under 1 MiB, so the
 * projection target is sized per turn from what the prompt leaves of that
 * cap, and an image the store could not fit under its share is dropped to
 * the `[image: …]` caption (doctor note) instead of 413ing the whole turn.
 */

test("an oversized raw image (no readImageRequest) is dropped, not shipped: caption + doctor note", async (t) => {
  const { adapter, agentStart } = mountStream(t, DONE_EVENTS, {
    readImage: async () => ({ data: new Uint8Array(2 * 1024 * 1024) }), // 2 MB > any per-image share
  });
  const chunks = await run(adapter, runOptions());
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" }, "the turn still finishes");
  const content = agentStart().content;
  assert.equal(content.length, 1, "the oversized image is dropped, the text stands alone");
  assert.match(content[0].text, /\[image: diagram\.png\]/, "the caption still names the file");
  assert.match(content[0].text, /未随轮转发/, "the model is told the image did not ride along");
  assert.match(
    adapter.server.lastCall.detail,
    /图像未转发（超网关 1MiB 请求上限）：diagram\.png（2\.0MB）/,
    "the doctor line says why and which file",
  );
});

test("a projection whose ladder ran out of byte budget is dropped the same way", async (t) => {
  let seenTarget = null;
  const { adapter, agentStart } = mountStream(t, DONE_EVENTS, {
    readImageRequest: async (_attachment, target) => {
      seenTarget = target;
      return { data: new Uint8Array(2 * 1024 * 1024), mediaType: "image/jpeg" }; // over target.maxBytes
    },
  });
  const chunks = await run(adapter, runOptions());
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  assert.equal(agentStart().content.length, 1, "the over-budget projection is dropped");
  assert.match(adapter.server.lastCall.detail, /图像未转发/, "the doctor line carries the drop");
  assert.ok(seenTarget, "the store was asked for a bounded projection");
});

test("the per-turn target splits the gateway body cap across the turn's images", async (t) => {
  // Single image: the long edge stays at IMAGE_SIDE (1536) and the byte share
  // is 3/4 of what the prompt leaves of the 1 MiB body cap — ~750–785 KiB
  // for a small test prompt.
  let target1 = null;
  const one = mountStream(t, DONE_EVENTS, {
    readImageRequest: async (_attachment, target) => {
      target1 = target;
      return { data: IMAGE_BYTES, mediaType: "image/jpeg" };
    },
  });
  await run(one.adapter, runOptions());
  assert.deepEqual([target1.width, target1.height], [1536, 1536], "N=1 keeps the full side");
  assert.ok(
    target1.maxBytes > 700 * 1024 && target1.maxBytes < 800 * 1024,
    `N=1 share ≈ 750–785 KiB, got ${target1.maxBytes}`,
  );
  assert.ok(
    one.agentStart().content[1].imageUrl.url.startsWith("data:image/jpeg;base64,"),
    "the projected MIME rides along",
  );

  // Two images: the side drops to ~1536/√2 and the byte share halves.
  let target2 = null;
  const two = mountStream(t, DONE_EVENTS, {
    readImageRequest: async (_attachment, target) => {
      target2 = target;
      return { data: IMAGE_BYTES, mediaType: "image/jpeg" };
    },
  });
  await run(
    two.adapter,
    runOptions({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "看图" },
            imageBlock(),
            imageBlock({ attachmentId: "att-2" }),
          ],
        },
      ],
    }),
  );
  assert.equal(target2.width, 1086, "N=2 drops the side to round(1536/√2)");
  assert.ok(
    target2.maxBytes > 350 * 1024 && target2.maxBytes < 400 * 1024,
    `N=2 share ≈ half of N=1, got ${target2.maxBytes}`,
  );
  const content = two.agentStart().content;
  assert.equal(content.filter((c) => c.type === "image_url").length, 2, "both projected images ride along");
});

test("an untranscodable MIME (alpha webp kept as webp) is dropped with a MIME note", async (t) => {
  const { adapter, agentStart } = mountStream(t, DONE_EVENTS, {
    readImageRequest: async () => ({ data: IMAGE_BYTES, mediaType: "image/webp" }),
  });
  const chunks = await run(adapter, runOptions());
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  assert.equal(agentStart().content.length, 1, "the webp projection is dropped");
  assert.match(adapter.server.lastCall.detail, /图像未转发（MIME 不可转码）/, "the doctor line names the reason");
  assert.match(agentStart().content[0].text, /格式不受支持/, "the model is told it is a format, not a size, problem");
});

test("imageRequestTarget is the single-image worst case of the turn budget", async (t) => {
  const { adapter } = mountStream(t, DONE_EVENTS);
  assert.deepEqual(adapter.imageRequestTarget("catpaw", "999"), {
    width: 1536,
    height: 1536,
    maxBytes: 384 * 1024,
  }, "384 KiB pre-base64 leaves 512 KiB of the 1 MiB body for prompt + scaffold");
});
