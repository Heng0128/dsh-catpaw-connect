/**
 * Conversation continuity for the CatPaw bridge.
 *
 * The CLI keeps each conversation in its own on-disk store (per account, per
 * working directory, surviving CLI process restarts — measured 2026-11-12:
 * a conversation created in one `catpaw-cli server` process answers from the
 * same id under a second, freshly spawned process). The 妙手 app's own multi-
 * turn chat is exactly this: the first turn sends the whole context, later
 * turns send only the new message, and the CLI's stored transcript (plus the
 * backend's prompt cache and the CLI's own context compaction) carries the
 * rest.
 *
 * The bridge used to re-render DSH's entire transcript into one prompt on
 * every call. With `conversationContinuity` (default on) it instead:
 *
 *   - turn 1 of a DSH session (or after any divergence): a fresh
 *     `agent.start` — the full render the bridge has always sent;
 *   - later turns: the same `conversationId`, and `content` holds only the
 *     NEW DSH messages (tool results + the new user message), never the
 *     assistant messages the CLI already recorded itself.
 *
 * Divergence guards (each one falls back to a fresh conversation rather than
 * risk the model seeing a history DSH no longer claims):
 *   - a transcript PREFIX that no longer matches what was sent (the user
 *     edited history in DSH) — `boundaryHash`;
 *   - the transcript got SHORTER (messages deleted);
 *   - model / permissionMode / working directory / signed-in account changed
 *     (they are part of the index key, so a change is a miss, not a match);
 *   - the previous call did not finish clean (error, timeout, user stop).
 *
 * The mapping lives on disk next to 妙手's own data folder, so it survives a
 * DSH restart — a session closed and reopened in the GUI continues where the
 * CLI's store left off.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export function sha256(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

/**
 * Fingerprint of the transcript prefix that the CLI conversation already
 * contains. `messages.slice(0, count)` is JSON-stringified whole: byte-
 * stable for an untouched DSH session, and any edit — a reworded message, a
 * deleted tool result — moves the hash.
 */
export function boundaryHash(messages, count) {
  return sha256(JSON.stringify((Array.isArray(messages) ? messages : []).slice(0, Math.max(0, count))));
}

/** One index key: everything that must stay identical for a delta to be safe. */
export function conversationKey({ uid, sessionId, model, permissionMode, directory }) {
  return [uid ?? "", sessionId ?? "", model ?? "", permissionMode ?? "", directory ?? ""].join("\u0000");
}

/** The most recent N entries survive a persist; older sessions fall out. */
const MAX_ENTRIES = 100;

const LOCK_TIMEOUT_MS = 2000;
const LOCK_RETRY_MS = 25;
const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user. Anything
    // other than a definitive ESRCH is treated as live, never stolen.
    return error?.code !== "ESRCH";
  }
}

function isLockContention(error) {
  return error?.code === "EEXIST" || error?.code === "ENOTEMPTY" || error?.code === "EPERM" || error?.code === "EACCES";
}

/**
 * A lock is a directory published by one atomic rename. The prepared directory
 * is never empty, so contenders cannot observe a half-written owner record.
 * Stale cleanup unlinks only that owner's uniquely named file; a replacement
 * lock cannot be removed even if it appears between the liveness check and
 * cleanup. An empty lock directory is also safe to remove because live locks
 * are published non-empty.
 */
function recoverStaleLock(lockPath) {
  let names;
  try {
    names = readdirSync(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (names.length === 0) {
    try {
      rmdirSync(lockPath);
    } catch {
      // intentional: another reaper may have removed the empty lock first
    }
    return;
  }
  if (names.length !== 1) return;

  const ownerFile = names[0];
  let owner;
  try {
    owner = JSON.parse(readFileSync(join(lockPath, ownerFile), "utf8"));
  } catch {
    return;
  }
  if (
    !isRecord(owner) ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0 ||
    typeof owner.token !== "string" ||
    ownerFile !== `${owner.token}.owner` ||
    processIsAlive(owner.pid)
  ) return;

  try {
    unlinkSync(join(lockPath, ownerFile));
  } catch {
    // intentional: the owner file may be gone; the rmdir below finishes up
  }
  try {
    rmdirSync(lockPath);
  } catch {
    // intentional: a lock directory that is already gone needs no cleanup
  }
}

function acquireIndexLock(path, timeoutMs = LOCK_TIMEOUT_MS) {
  const lockPath = `${path}.lock`;
  const token = randomUUID();
  const prepared = `${lockPath}.${process.pid}.${token}.tmp`;
  const ownerFile = `${token}.owner`;
  const deadline = performance.now() + timeoutMs;

  try {
    mkdirSync(prepared, { mode: 0o700 });
    writeFileSync(join(prepared, ownerFile), JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), {
      flag: "wx",
      mode: 0o600,
    });

    while (true) {
      try {
        renameSync(prepared, lockPath);
        return () => {
          try {
            unlinkSync(join(lockPath, ownerFile));
          } catch {
            // intentional: releasing is best effort; nothing to unlink is fine
          }
          try {
            rmdirSync(lockPath);
          } catch {
            // intentional: the lock dir may be gone; release must never throw
          }
        };
      } catch (error) {
        if (!isLockContention(error)) throw error;
        try {
          recoverStaleLock(lockPath);
        } catch {}
      }
      if (performance.now() >= deadline) return null;
      Atomics.wait(LOCK_WAIT, 0, 0, LOCK_RETRY_MS);
    }
  } finally {
    // After a successful rename this path no longer exists; after a crash the
    // orphan is outside the canonical lock path and cannot block writers.
    try {
      rmSync(prepared, { recursive: true, force: true });
    } catch {
      // intentional: a successful rename already moved it; cleanup is optional
    }
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validEntry(key, entry) {
  if (!isRecord(entry) || entry.key !== key) return false;
  if (!Number.isFinite(entry.at) || entry.at < 0 || typeof entry.ok !== "boolean") return false;
  // Dirty markers only need to identify themselves. A usable mapping must
  // carry every field planContinuity relies on, with primitive types intact.
  if (!entry.ok) return true;
  return (
    typeof entry.conversationId === "string" &&
    entry.conversationId.length > 0 &&
    Number.isSafeInteger(entry.sentCount) &&
    entry.sentCount >= 0 &&
    typeof entry.boundaryHash === "string" &&
    typeof entry.catalogHash === "string"
  );
}

function readEntries(path) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(data) || !isRecord(data.entries)) throw new Error("malformed conversation index");
  const entries = new Map();
  for (const [key, entry] of Object.entries(data.entries)) {
    if (validEntry(key, entry)) entries.set(key, entry);
  }
  return entries;
}

function writeIndexAtomic(path, text) {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, text, "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (error) {
    if (created) {
      try {
        unlinkSync(tmp);
      } catch {}
    }
    throw error;
  }
}

/**
 * Doctor-line wording for a persist() IO fault: the lock budget running out
 * is recorded by its own branch ("锁超时"); everything else arrives here as
 * a filesystem error and is named by its code when Node supplies one.
 */
export function describeWriteFailure(error) {
  const code = typeof error?.code === "string" && error.code.length > 0 ? ` ${error.code}` : "";
  return `IO${code}`;
}

export class ConversationIndex {
  constructor(path, options = {}) {
    this.path = String(path ?? "");
    this.entries = new Map();
    // Local changes must survive a failed write; untouched rows may be stale
    // snapshots of keys that another process has since forgotten.
    this.dirtyKeys = new Set();
    this.removedKeys = new Set();
    // Observability only. A persist() that cannot reach disk never changes a
    // continuity decision — the in-memory row still serves deltas and the
    // degraded path stays "fresh next round" — it just stops being silent:
    // the doctor's 上一次调用 line reads `lastWriteError` back.
    this.lastWriteError = null;
    this.writeFailureCount = 0;
    // Test seam: shrink the cross-process lock budget instead of waiting 2s.
    const timeout = Number(options.lockTimeoutMs);
    this.lockTimeoutMs = Number.isFinite(timeout) && timeout >= 0 ? timeout : LOCK_TIMEOUT_MS;
    this.load();
  }

  noteWriteFailure(reason) {
    this.writeFailureCount += 1;
    this.lastWriteError = { at: Date.now(), reason };
  }

  load() {
    try {
      this.entries = readEntries(this.path);
      this.dirtyKeys.clear();
      this.removedKeys.clear();
    } catch {
      // intentional: a missing or corrupt index starts empty and is rewritten
    }
  }

  get(key) {
    const entry = this.entries.get(key);
    // A dirty marker (`ok: false`) is a real row: it carries what the backend
    // already did before the turn broke, which is exactly what `planDirty`
    // needs to choose resume / continue / fresh. Withholding it here would
    // make every broken turn fall back to `fresh` and replay side effects.
    return validEntry(key, entry) ? entry : undefined;
  }

  set(key, entry) {
    if (typeof key !== "string" || !validEntry(key, entry)) return;
    this.entries.set(key, entry);
    this.dirtyKeys.add(key);
    this.removedKeys.delete(key);
    this.persist();
  }

  forget(key) {
    if (!this.entries.delete(key)) return;
    this.dirtyKeys.delete(key);
    this.removedKeys.add(key);
    this.persist();
  }

  persist() {
    if (!this.path) return;
    let releaseLock;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      releaseLock = acquireIndexLock(this.path, this.lockTimeoutMs);
      if (!releaseLock) {
        // The lock budget ran out: nothing was written, the local row stays
        // retryable, and the failure is now on the record instead of silent.
        this.noteWriteFailure("锁超时");
        return;
      }

      let disk = new Map();
      let diskReadable = false;
      try {
        disk = readEntries(this.path);
        diskReadable = true;
      } catch {
        // intentional: index file unreadable or mid-write; rebuild from scratch
        // A missing/corrupt file is an empty merge source, not a reason to
        // discard valid local mappings or fail the caller's model request.
      }

      const merged = new Map(disk);
      for (const [key, entry] of this.entries) {
        if (!validEntry(key, entry)) continue;
        // An untouched row absent from a readable disk file was forgotten by
        // another instance. New/updated rows and unreadable-disk fallbacks stay.
        if (diskReadable && !this.dirtyKeys.has(key) && !disk.has(key)) continue;
        const current = merged.get(key);
        if (!current || entry.at >= current.at) merged.set(key, entry);
      }
      for (const key of this.removedKeys) merged.delete(key);

      const kept = [...merged.values()]
        .sort((a, b) => b.at - a.at)
        .slice(0, MAX_ENTRIES);
      const text = JSON.stringify({ entries: Object.fromEntries(kept.map((entry) => [entry.key, entry])) });
      writeIndexAtomic(this.path, text);
      // Commit the in-memory prune only after the durable write succeeds, so
      // every pending local row remains available to a later retry.
      this.entries = new Map(kept.map((entry) => [entry.key, entry]));
      this.dirtyKeys.clear();
      this.removedKeys.clear();
      // A durable write repairs the mapping; the failure note is not sticky.
      this.lastWriteError = null;
    } catch (error) {
      // Same degradation as before — a failed write only costs continuity,
      // never correctness — but the reason is now recorded (the lock timeout
      // names itself above; any other fault reaches here with its IO code).
      // Pending local changes remain retryable.
      this.noteWriteFailure(describeWriteFailure(error));
    } finally {
      if (releaseLock) releaseLock();
    }
  }
}

/**
 * The delta's body when nothing new is on screen yet: a repeated call for the
 * same transcript (a harness retry of the very turn just answered). Saying so
 * in plain words is what a user would say, and it keeps the model from
 * treating an empty user message as a protocol glitch.
 */
export const CONTINUATION_NOTE = "（这一轮没有新增内容——是上一轮请求的重复。请基于当前上下文继续任务，或就上一轮的问题重新作答，不要重复已完成的步骤。）";

/**
 * The body a resumed or continued call carries on top of its delta.
 *
 * Both cases reuse the CLI conversation that broke mid-turn, so the model
 * already "remembers" what it did — the note only tells it how the previous
 * attempt ended and what must not be repeated.
 */
export const RECOVERY_NOTES = {
  resume:
    "（上一轮在本会话里已经执行过工具调用，结果就保存在这段会话历史中。请基于已有的工具结果继续任务，不要重复已经执行过的工具调用。）",
  continue:
    "（上一轮的回答在传输中断处被截断，已经写出的正文保存在这段会话历史里。请从断点处继续完成，不要重复已经写出的内容。）",
};

/**
 * What a dirty mapping may still be reused for.
 *
 * Three outcomes, ordered by how much the backend already did with the turn
 * that broke:
 *
 *  - `resume`   — at least one tool reached execution. Replaying the transcript
 *                 would run that tool a second time, so the only safe move is
 *                 to keep the same CLI conversation and let the model continue
 *                 on the results it already holds.
 *  - `continue` — no tool ran, but assistant text was already committed to the
 *                 CLI conversation. Re-rendering fresh would duplicate that
 *                 text; continuing lets the model finish from the breakpoint.
 *  - `fresh`    — nothing durable happened, or the conversation can no longer
 *                 be addressed. Start clean, exactly as before.
 *
 * Every reuse also requires the stored prefix to still match the transcript: a
 * dirty marker in front of an edited transcript is not a delta, and a marker
 * whose `sentCount` now exceeds the transcript is stale by definition.
 */
function planDirty(entry, list) {
  const conversationId = typeof entry.conversationId === "string" ? entry.conversationId : "";
  const sentCount = Number.isSafeInteger(entry.sentCount) && entry.sentCount >= 0 ? entry.sentCount : -1;
  const prefixIntact =
    entry.backendSessionAlive === true &&
    conversationId.length > 0 &&
    sentCount >= 0 &&
    sentCount <= list.length &&
    (typeof entry.boundaryHash !== "string" || boundaryHash(list, sentCount) === entry.boundaryHash);
  if (!prefixIntact) return { mode: "fresh", reason: "dirty" };
  if (typeof entry.sideEffects === "string" && entry.sideEffects !== "none") {
    return { mode: "resume", reason: "dirty-side-effects", fromIndex: sentCount, conversationId };
  }
  if (entry.partialCommitted === true) {
    return { mode: "continue", reason: "dirty-partial", fromIndex: sentCount, conversationId };
  }
  return { mode: "fresh", reason: "dirty" };
}

/**
 * Whether a stored mapping can serve this call as a delta, and what the delta
 * sends. Pure — the caller feeds it the pieces and gets back a decision, so
 * the guards are unit-testable without a CLI.
 *
 * `entry` is the stored mapping for this call's key, or undefined; `messages`
 * is the DSH transcript; `sentCount` / `storedHash` are what the store's
 * prefix was last verified against.
 *
 * `purpose` is the DSH auxiliary request purpose (`GenerateOptions.purpose`).
 * Ordinary conversation calls leave it absent; when a host asks for an
 * auxiliary turn (summaries, title generation, evals...) it is NOT the same
 * conversation as the user's live thread, and its messages must never advance
 * the CLI conversation's delta baseline. Such a call always re-renders fresh
 * on its own (separate) CLI conversation.
 */
export function planContinuity({ settings, entry, messages, catalogHash, purpose }) {
  const list = Array.isArray(messages) ? messages : [];
  if (!settings?.conversationContinuity) return { mode: "fresh", reason: "disabled" };
  if (typeof purpose === "string" && purpose.length > 0) {
    return { mode: "fresh", reason: "auxiliary" };
  }
  if (!entry) return { mode: "fresh", reason: "no-mapping" };
  // A mapping whose turn never finished clean. What the next call may do with
  // it depends on what the backend already did before the break — the dirty
  // marker written on the failure path records precisely that.
  if (entry.ok === false) return planDirty(entry, list);
  // A mapping that lost its conversationId (a hand-mangled or truncated JSON
  // entry, or a CLI conversation store that was wiped while this mapping
  // survived) would send the delta into a fresh blank conversation: the model
  // silently loses the whole context. A delta without a conversation id is
  // not a delta.
  if (typeof entry.conversationId !== "string" || entry.conversationId.length === 0) {
    return { mode: "fresh", reason: "no-conversation-id" };
  }
  if (list.length < entry.sentCount) return { mode: "fresh", reason: "shorter" };
  if (boundaryHash(list, entry.sentCount) !== entry.boundaryHash) {
    // The prefix the CLI conversation contains is no longer what DSH shows.
    return { mode: "fresh", reason: "edited" };
  }
  return {
    mode: "delta",
    fromIndex: entry.sentCount,
    catalogChanged: catalogHash !== undefined && entry.catalogHash !== catalogHash,
    conversationId: entry.conversationId,
  };
}
