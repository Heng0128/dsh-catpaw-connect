import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fetchModelTypes } from "../login.mjs";
import { readAuth } from "./config.mjs";

/**
 * The `rate` / `marketing` fields of `DEFAULT_MODELS` were measured against
 * the model-types endpoint; the moment 妙手 retires a promo or adds a free
 * model the static table is stale, and the picker's free/paid split follows
 * it. A short-lived cache of the live catalogue (same 10-minute TTL the
 * reference plugins use) fixes that: whenever it is warm, live values win,
 * and a failed fetch simply keeps serving what was last seen — the picker
 * and the conversation must never depend on the network.
 */
export const LIVE_CATALOG_TTL_MS = 600000;

/**
 * Legacy/default bucket retained for callers that do not pass settings.
 * Settings-aware callers use an isolated bucket per credential + endpoint.
 */
export const liveCatalog = { map: new Map(), source: "static", at: 0, refreshing: false };
const profileCatalogs = new Map();

function normalizeAuthPath(authPath) {
  const value = String(authPath ?? "").trim();
  if (!value) return "";
  const absolute = resolve(value);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function normalizeBaseURL(baseURL) {
  return String(baseURL ?? "").trim().replace(/\/+$/, "");
}

function profileIdentity(settings) {
  return JSON.stringify([normalizeAuthPath(settings.authPath), normalizeBaseURL(settings.baseURL)]);
}

function catalogFor(settings) {
  // Array callbacks such as `models.map(mergedModel)` pass an index as the
  // second argument; only an actual settings object selects a profile bucket.
  if (settings === null || typeof settings !== "object") return liveCatalog;
  const key = profileIdentity(settings);
  let catalog = profileCatalogs.get(key);
  if (!catalog) {
    catalog = { map: new Map(), source: "static", at: 0, refreshing: false };
    profileCatalogs.set(key, catalog);
  }
  return catalog;
}

function replaceCatalog(catalog, models, source) {
  catalog.map = new Map((Array.isArray(models) ? models : []).map((model) => [String(model.id), model]));
  catalog.source = source;
  catalog.at = Date.now();
  return catalog;
}

/** Write through a unique, private temp file so concurrent processes cannot collide. */
function writeCatalogAtomic(path, text) {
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

/** The persisted mirror of one normalized profile's live catalogue, next to the credential. */
function persistedCatalogPath(settings) {
  const digest = createHash("sha256").update(profileIdentity(settings)).digest("hex");
  return join(dirname(settings.authPath), "dsh-bridge", `live-catalog-${digest}.json`);
}

/**
 * Write the last successfully-fetched live catalogue down, so a cold start
 * (fresh process, empty in-memory cache) still offers each model's own
 * effort / thinking tiers and context caps — the drifted ladders from the
 * live `paramDefs` / `contextMax` — instead of falling to the generic
 * three-tier ladder until the next fetch lands.
 *
 * The file is an optimization, never a correctness dependency (the same
 * philosophy as `ConversationIndex.persist`): a failed write silently
 * degrades to the old always-correct cold-cache behaviour.
 */
export function persistCatalog(settings, models) {
  if (!settings?.authPath) return;
  try {
    const path = persistedCatalogPath(settings);
    mkdirSync(dirname(path), { recursive: true });
    const text = JSON.stringify({ identity: profileIdentity(settings), at: Date.now(), models });
    writeCatalogAtomic(path, text);
  } catch {
    // intentional: the catalogue cache is optional; the built-in table still serves
    // see the note above
  }
}

/**
 * Hydrate the matching in-memory bucket from the persisted catalogue. The
 * disk rows only ever enter that bucket's merge map — never the picker's
 * source list — so a live-only row cannot leak into `listModels`.
 *
 * `at` carries the PERSISTED timestamp, not now: a disk hit is stale-live,
 * not fresh, so the TTL check still fires a live refresh. Any read / parse /
 * shape failure is a no-op: the cache is left exactly as found.
 */
export function loadPersistedCatalog(settings) {
  if (!settings?.authPath) return;
  const catalog = catalogFor(settings);
  const identity = profileIdentity(settings);
  try {
    const parsed = JSON.parse(readFileSync(persistedCatalogPath(settings), "utf8"));
    if (!parsed || parsed.identity !== identity || !Array.isArray(parsed.models)) return catalog;
    for (const model of parsed.models) {
      if (!model || typeof model.id !== "string") return catalog;
    }
    catalog.map = new Map(parsed.models.map((model) => [String(model.id), model]));
    catalog.source = "disk";
    catalog.at = Number.isFinite(parsed.at) ? parsed.at : 0;
    return catalog;
  } catch {
    // missing / unreadable / unparseable / malformed: leave the cache as found
    return catalog;
  }
}

export function refreshLiveCatalog(getSettings) {
  const settings = getSettings();
  const catalog = catalogFor(settings);
  if (catalog.refreshing || Date.now() - catalog.at < LIVE_CATALOG_TTL_MS) return;
  // A cold cache hydrates from the last successful fetch before anything
  // else: the hydration needs no token, so even a refresh that stops at the
  // auth gate still serves the drifted tiers from disk in the meantime.
  if (catalog.map.size === 0) loadPersistedCatalog(settings);
  const auth = readAuth(settings.authPath, { required: false });
  if (!auth) return;
  catalog.refreshing = true;
  fetchModelTypes(auth.token, { baseURL: settings.baseURL })
    .then((models) => {
      if (models.length > 0) {
        replaceCatalog(catalog, models, "live");
        persistCatalog(settings, models);
      }
      catalog.at = Date.now(); // a completed fetch (even empty) retires the TTL window
    })
    .catch(() => {}) // a rejected fetch leaves `at` stale → retried next window
    .finally(() => {
      catalog.refreshing = false;
    });
}

/**
 * A configured entry with the live cost data laid over it, by modelTypeId.
 * A concrete live number overrides the static one; an upstream that withholds
 * the rate (Auto) leaves the static value untouched.
 */
export function mergedModel(entry, settings) {
  if (!entry) return entry;
  const live = catalogFor(settings).map.get(String(entry.id));
  if (!live) return entry;
  const out = { ...entry };
  if (Number.isFinite(live.rate)) out.rate = live.rate;
  if (live.marketing) out.marketing = live.marketing;
  // The reasoning ladder and the context value follow the live definitions:
  // upstream adding a tier or capping a window changes what the picker offers
  // and what the next call sends, without a plugin release.
  if (Array.isArray(live.paramDefs) && live.paramDefs.length > 0) out.paramDefs = live.paramDefs;
  // `contextWindow` feeds the host's model resolution, which hard-requires a
  // positive integer; only a live `contextMax` that is itself a positive
  // integer may override the static value (a fractional / string / zero /
  // negative upstream value must not poison the picker).
  if (Number.isInteger(live.contextMax) && live.contextMax > 0) out.contextWindow = live.contextMax;
  // A live row's vision flag wins over the static one. `normalizeModelType`
  // only ever emits a boolean (or omits it), so guard on the boolean: a live
  // row without `supportImage` leaves the static value — or its absence — alone.
  if (typeof live.supportImage === "boolean") out.supportImage = live.supportImage;
  return out;
}

/** Whether the selected live cache has answered at least once in this process. */
export function liveCatalogSource(settings) {
  return catalogFor(settings).source;
}

/**
 * The live cache's rows (what the last successful fetch / persisted mirror
 * holds), for surfaces that report catalogue size without refreshing anything.
 * Read-only: callers must not mutate the returned array or its entries.
 */
export function liveCatalogEntries(settings) {
  return [...catalogFor(settings).map.values()];
}

/** Replace one profile's cache without mutating another profile or the legacy bucket. */
export function replaceLiveCatalog(settings, models, source = "live") {
  return replaceCatalog(catalogFor(settings), models, source);
}

/**
 * Replace the legacy cache with a given row set for the duration of one test,
 * and get the previous state back. The only supported way to unit-test the
 * merge without a network.
 */
export function withLiveCatalog(entries) {
  const previous = { map: liveCatalog.map, source: liveCatalog.source, at: liveCatalog.at };
  replaceCatalog(liveCatalog, entries, "live");
  return () => {
    liveCatalog.map = previous.map;
    liveCatalog.source = previous.source;
    liveCatalog.at = previous.at;
  };
}
