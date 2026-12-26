import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_ROUNDS_PER_SESSION = 500;
const MAX_SESSIONS = 200;
const DEFAULT_HISTORY_LIMIT = 20;
const GLOBAL_HISTORY_LIMIT = 20;
const STREAM_IDLE_RESET_MS = 15_000;
const SAVE_DEBOUNCE_MS = 400;
const STORE_VERSION = 3;
const USAGE_FILE = "usage.json";
const SESSIONS_DIR = "sessions";
const LEGACY_STORE_FILE = "stats.json";
const LEGACY_BACKUP_FILE = "stats.json.bak";
const LOCK_FILE = ".usage.lock";
const LOCK_STALE_MS = 5_000;
const IDLE_TEXT = "—";
const IDLE_TOOLTIP = "点击查看输出速度统计";

let ctxRef = null;
let dataDir = "";
let usageFile = "";
let sessionsDir = "";
let legacyStoreFile = "";
let lockFile = "";
let store = { version: STORE_VERSION, sessions: {}, usage: createEmptyUsage() };
let usageDelta = createEmptyUsage();
let usageDirty = false;
const dirtySessions = new Set();
let saveTimer = null;
/** @type {Map<string, {requestId:string, avgTps:number, ttftMs:number|null, outputTokens:number|null, model:string|null, provider:string|null, updatedAt:number}>} */
const currentBySession = new Map();
/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const idleTimers = new Map();
/** @type {Map<string, string>} */
const providerNames = new Map();

function formatSlotSpeed(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  if (value >= 100) return value.toFixed(0);
  if (value >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

function modelLabel(model) {
  if (!model || typeof model !== "object") return null;
  const id = typeof model.modelId === "string" && model.modelId.trim() ? model.modelId.trim() : "";
  if (!id) return null;
  return id;
}

function providerLabel(model) {
  if (!model || typeof model !== "object") return null;
  const id = typeof model.providerId === "string" && model.providerId.trim() ? model.providerId.trim() : "";
  return id || null;
}

async function refreshProviderNames() {
  try {
    const list = await ctxRef?.models?.list?.();
    if (!Array.isArray(list)) return;
    for (const model of list) {
      if (!model || typeof model !== "object") continue;
      const providerId = typeof model.providerId === "string" ? model.providerId.trim() : "";
      const providerName = typeof model.providerName === "string" ? model.providerName.trim() : "";
      if (providerId && providerName) providerNames.set(providerId, providerName);
    }
  } catch (error) {
    ctxRef?.log?.warn?.(`zcode-token-speed models.list failed: ${error?.message ?? String(error)}`);
  }
}

function resolveProviderName(provider) {
  if (typeof provider !== "string" || !provider.trim()) return null;
  return providerNames.get(provider) || provider;
}

function withProviderName(item) {
  if (!item || typeof item !== "object") return item;
  const provider = typeof item.provider === "string" && item.provider.trim() ? item.provider.trim() : null;
  return { ...item, provider, providerName: provider ? resolveProviderName(provider) : null };
}

function resolveDataDir(ctx) {
  const p = ctx?.extension?.dataPath;
  if (typeof p === "string" && p.trim()) return p.trim();
  // Fallback mirrors the host layout: <name>@<marketplace>, e.g. zcode-token-speed@inline.
  const id = ctx?.extension?.id;
  const pluginId = typeof id === "string" && id.trim() ? id.trim() : "zcode-token-speed@inline";
  return path.join(os.homedir(), ".zcode", "cli", "plugins", "data", pluginId);
}

const UNKNOWN_MODEL = "未知模型";
const UNKNOWN_PROVIDER = "未记录供应商";

function roundModelKey(round) {
  return typeof round?.model === "string" && round.model.trim() ? round.model.trim() : UNKNOWN_MODEL;
}

function roundProviderKey(round) {
  return typeof round?.provider === "string" && round.provider.trim() ? round.provider.trim() : UNKNOWN_PROVIDER;
}

function createBucket() {
  return { rounds: 0, tokens: 0, tpsSum: 0, tpsCount: 0, ttftSum: 0, ttftCount: 0 };
}

function normalizeBucket(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    rounds: Number.isFinite(raw.rounds) && raw.rounds >= 0 ? raw.rounds : 0,
    tokens: Number.isFinite(raw.tokens) && raw.tokens >= 0 ? raw.tokens : 0,
    tpsSum: Number.isFinite(raw.tpsSum) ? raw.tpsSum : 0,
    tpsCount: Number.isFinite(raw.tpsCount) && raw.tpsCount >= 0 ? raw.tpsCount : 0,
    ttftSum: Number.isFinite(raw.ttftSum) ? raw.ttftSum : 0,
    ttftCount: Number.isFinite(raw.ttftCount) && raw.ttftCount >= 0 ? raw.ttftCount : 0,
  };
}

function addToBucket(bucket, round, tokens) {
  bucket.rounds = (Number.isFinite(bucket.rounds) ? bucket.rounds : 0) + 1;
  bucket.tokens = (Number.isFinite(bucket.tokens) ? bucket.tokens : 0) + tokens;
  if (Number.isFinite(round.avgTps)) {
    bucket.tpsSum = (Number.isFinite(bucket.tpsSum) ? bucket.tpsSum : 0) + round.avgTps;
    bucket.tpsCount = (Number.isFinite(bucket.tpsCount) ? bucket.tpsCount : 0) + 1;
  }
  if (Number.isFinite(round.ttftMs)) {
    bucket.ttftSum = (Number.isFinite(bucket.ttftSum) ? bucket.ttftSum : 0) + round.ttftMs;
    bucket.ttftCount = (Number.isFinite(bucket.ttftCount) ? bucket.ttftCount : 0) + 1;
  }
}

function createEmptyUsage() {
  return { totalTokens: 0, totalRounds: 0, models: {} };
}

function addRoundToUsage(usage, round) {
  if (!usage || typeof usage !== "object") return;
  if (!usage.models || typeof usage.models !== "object") usage.models = {};
  const tokens = Number.isFinite(round.outputTokens) && round.outputTokens > 0 ? round.outputTokens : 0;
  usage.totalRounds = (Number.isFinite(usage.totalRounds) ? usage.totalRounds : 0) + 1;
  usage.totalTokens = (Number.isFinite(usage.totalTokens) ? usage.totalTokens : 0) + tokens;

  const model = roundModelKey(round);
  let item = usage.models[model];
  if (!item || typeof item !== "object") {
    item = createBucket();
    usage.models[model] = item;
  }
  addToBucket(item, round, tokens);

  if (!item.providers || typeof item.providers !== "object") item.providers = {};
  const provider = roundProviderKey(round);
  let providerItem = item.providers[provider];
  if (!providerItem || typeof providerItem !== "object") {
    providerItem = createBucket();
    item.providers[provider] = providerItem;
  }
  addToBucket(providerItem, round, tokens);
}

function buildUsageFromSessions(sessions) {
  const usage = createEmptyUsage();
  for (const session of Object.values(sessions)) {
    for (const round of session?.rounds ?? []) addRoundToUsage(usage, round);
  }
  return usage;
}

function buildProviderUsageFromSessions(sessions, model) {
  const providers = {};
  for (const session of Object.values(sessions)) {
    for (const round of session?.rounds ?? []) {
      if (roundModelKey(round) !== model) continue;
      const provider = roundProviderKey(round);
      let bucket = providers[provider];
      if (!bucket) {
        bucket = createBucket();
        providers[provider] = bucket;
      }
      const tokens = Number.isFinite(round.outputTokens) && round.outputTokens > 0 ? round.outputTokens : 0;
      addToBucket(bucket, round, tokens);
    }
  }
  return providers;
}

function normalizeUsage(raw, sessions) {
  if (!raw || typeof raw !== "object" || !raw.models || typeof raw.models !== "object") {
    return buildUsageFromSessions(sessions);
  }
  if (!Number.isFinite(raw.totalTokens) || !Number.isFinite(raw.totalRounds)) {
    return buildUsageFromSessions(sessions);
  }
  const models = {};
  for (const [model, item] of Object.entries(raw.models)) {
    const bucket = normalizeBucket(item);
    if (!bucket) continue;

    let providers = {};
    if (item.providers && typeof item.providers === "object" && Object.keys(item.providers).length > 0) {
      for (const [provider, providerItem] of Object.entries(item.providers)) {
        const normalized = normalizeBucket(providerItem);
        if (normalized) providers[provider] = normalized;
      }
    } else {
      // Legacy usage records have no provider breakdown: rebuild it from stored session
      // rounds, then put any pruned remainder into the unknown-provider bucket.
      providers = buildProviderUsageFromSessions(sessions, model);
      let seenRounds = 0;
      let seenTokens = 0;
      for (const providerItem of Object.values(providers)) {
        seenRounds += providerItem.rounds;
        seenTokens += providerItem.tokens;
      }
      const missingRounds = Math.max(0, bucket.rounds - seenRounds);
      const missingTokens = Math.max(0, bucket.tokens - seenTokens);
      if (missingRounds > 0 || missingTokens > 0) {
        let unknown = providers[UNKNOWN_PROVIDER];
        if (!unknown) {
          unknown = createBucket();
          providers[UNKNOWN_PROVIDER] = unknown;
        }
        unknown.rounds += missingRounds;
        unknown.tokens += missingTokens;
        // Pruned rounds carry no speed/TTFT detail; a partial average from the
        // surviving rounds would misrepresent the whole bucket.
        unknown.tpsSum = 0;
        unknown.tpsCount = 0;
        unknown.ttftSum = 0;
        unknown.ttftCount = 0;
      }
    }

    models[model] = { ...bucket, providers };
  }
  return {
    totalTokens: Math.max(0, raw.totalTokens),
    totalRounds: Math.max(0, raw.totalRounds),
    models,
  };
}

function sleepSync(ms) {
  try {
    const buffer = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(buffer, 0, 0, ms);
  } catch {
    // ignore if unavailable
  }
}

function quarantineFile(file, label) {
  try {
    if (!fs.existsSync(file)) return;
    const dest = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.renameSync(file, dest);
    ctxRef?.log?.warn?.(`zcode-token-speed ${label} corrupted; moved to ${dest}`);
  } catch (error) {
    ctxRef?.log?.warn?.(`zcode-token-speed failed to quarantine ${label}: ${error?.message ?? String(error)}`);
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function sessionFilePath(sessionId) {
  const hash = createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 32);
  return path.join(sessionsDir, `${hash}.json`);
}

function normalizeRound(r) {
  if (!r || typeof r !== "object") return null;
  if (typeof r.requestId !== "string") return null;
  if (!Number.isFinite(r.avgTps) || r.avgTps < 0) return null;
  return {
    requestId: r.requestId,
    avgTps: r.avgTps,
    ttftMs: Number.isFinite(r.ttftMs) && r.ttftMs >= 0 ? r.ttftMs : null,
    outputTokens: Number.isFinite(r.outputTokens) && r.outputTokens >= 0 ? r.outputTokens : null,
    model: typeof r.model === "string" ? r.model : null,
    provider: typeof r.provider === "string" ? r.provider : null,
    finishedAt: Number.isFinite(r.finishedAt) ? r.finishedAt : 0,
  };
}

function normalizeRounds(rawRounds) {
  if (!Array.isArray(rawRounds)) return [];
  return rawRounds
    .map(normalizeRound)
    .filter((round) => round !== null)
    .slice(-MAX_ROUNDS_PER_SESSION);
}

function readSessionFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      ctxRef?.log?.warn?.(`zcode-token-speed session read failed (${path.basename(file)}): ${error?.message ?? String(error)}`);
    }
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") throw new Error("invalid session file");
    const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId : "";
    if (!sessionId) throw new Error("missing sessionId");
    return { sessionId, rounds: normalizeRounds(parsed.rounds) };
  } catch {
    quarantineFile(file, `session file ${path.basename(file)}`);
    return null;
  }
}

function readUsageFile() {
  let text;
  try {
    text = fs.readFileSync(usageFile, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      ctxRef?.log?.warn?.(`zcode-token-speed usage read failed: ${error?.message ?? String(error)}`);
    }
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !parsed.models ||
      typeof parsed.models !== "object" ||
      !Number.isFinite(parsed.totalTokens) ||
      !Number.isFinite(parsed.totalRounds)
    ) {
      throw new Error("invalid usage file");
    }
    return normalizeUsage(parsed, store.sessions);
  } catch {
    quarantineFile(usageFile, "usage data");
    return null;
  }
}

function readLegacyStatsFile() {
  let text;
  try {
    text = fs.readFileSync(legacyStoreFile, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      ctxRef?.log?.warn?.(`zcode-token-speed legacy stats read failed: ${error?.message ?? String(error)}`);
    }
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || !parsed.sessions || typeof parsed.sessions !== "object") {
      throw new Error("invalid legacy stats file");
    }
    const sessions = {};
    for (const [sessionId, value] of Object.entries(parsed.sessions)) {
      if (!sessionId || !value || !Array.isArray(value.rounds)) continue;
      const rounds = normalizeRounds(value.rounds);
      if (rounds.length > 0) sessions[sessionId] = { rounds };
    }
    return { sessions, usage: normalizeUsage(parsed.usage, sessions) };
  } catch {
    quarantineFile(legacyStoreFile, "legacy stats");
    return null;
  }
}

function mergeBucketInto(target, source) {
  target.rounds += Number.isFinite(source.rounds) ? source.rounds : 0;
  target.tokens += Number.isFinite(source.tokens) ? source.tokens : 0;
  target.tpsSum += Number.isFinite(source.tpsSum) ? source.tpsSum : 0;
  target.tpsCount += Number.isFinite(source.tpsCount) ? source.tpsCount : 0;
  target.ttftSum += Number.isFinite(source.ttftSum) ? source.ttftSum : 0;
  target.ttftCount += Number.isFinite(source.ttftCount) ? source.ttftCount : 0;
}

function mergeUsageInto(target, source) {
  if (!source || typeof source !== "object") return target;
  target.totalTokens =
    (Number.isFinite(target.totalTokens) ? target.totalTokens : 0) +
    (Number.isFinite(source.totalTokens) ? source.totalTokens : 0);
  target.totalRounds =
    (Number.isFinite(target.totalRounds) ? target.totalRounds : 0) +
    (Number.isFinite(source.totalRounds) ? source.totalRounds : 0);
  if (!target.models || typeof target.models !== "object") target.models = {};
  for (const [model, item] of Object.entries(source.models ?? {})) {
    if (!item || typeof item !== "object") continue;
    let targetItem = target.models[model];
    if (!targetItem || typeof targetItem !== "object") {
      targetItem = createBucket();
      target.models[model] = targetItem;
    }
    mergeBucketInto(targetItem, item);
    if (item.providers && typeof item.providers === "object") {
      if (!targetItem.providers || typeof targetItem.providers !== "object") targetItem.providers = {};
      for (const [provider, bucket] of Object.entries(item.providers)) {
        if (!bucket || typeof bucket !== "object") continue;
        let targetBucket = targetItem.providers[provider];
        if (!targetBucket || typeof targetBucket !== "object") {
          targetBucket = createBucket();
          targetItem.providers[provider] = targetBucket;
        }
        mergeBucketInto(targetBucket, bucket);
      }
    }
  }
  return target;
}

function flushSession(sessionId) {
  const session = store.sessions[sessionId];
  if (!session || !Array.isArray(session.rounds) || session.rounds.length === 0) return true;
  const file = sessionFilePath(sessionId);
  try {
    const existing = readSessionFile(file);
    if (existing && existing.sessionId === sessionId) {
      const byId = new Map();
      for (const round of existing.rounds) byId.set(round.requestId, round);
      for (const round of session.rounds) byId.set(round.requestId, round);
      session.rounds = [...byId.values()]
        .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
        .slice(-MAX_ROUNDS_PER_SESSION);
    } else if (session.rounds.length > MAX_ROUNDS_PER_SESSION) {
      session.rounds = session.rounds.slice(-MAX_ROUNDS_PER_SESSION);
    }
    writeJsonAtomic(file, { version: STORE_VERSION, sessionId, rounds: session.rounds });
    return true;
  } catch (error) {
    ctxRef?.log?.warn?.(`zcode-token-speed session save failed (${sessionId}): ${error?.message ?? String(error)}`);
    return false;
  }
}

function acquireUsageLock(retries = 0) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") return false;
      try {
        const stat = fs.statSync(lockFile);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (attempt < retries) sleepSync(20);
      else return false;
    }
  }
  return false;
}

function releaseUsageLock() {
  try {
    fs.rmSync(lockFile, { force: true });
  } catch {
    // ignore
  }
}

function flushUsage(force = false) {
  if (!usageDirty && usageDelta.totalRounds === 0) return true;
  const locked = acquireUsageLock(force ? 4 : 0);
  if (!locked && !force) return false;
  if (!locked && force) {
    ctxRef?.log?.warn?.("zcode-token-speed usage lock busy during shutdown; saving without lock");
  }
  try {
    const disk = readUsageFile();
    const merged = disk ? mergeUsageInto(disk, usageDelta) : mergeUsageInto(createEmptyUsage(), store.usage);
    writeJsonAtomic(usageFile, { version: STORE_VERSION, ...merged });
    store.usage = normalizeUsage(merged, store.sessions);
    usageDelta = createEmptyUsage();
    usageDirty = false;
    return true;
  } catch (error) {
    ctxRef?.log?.warn?.(`zcode-token-speed usage save failed: ${error?.message ?? String(error)}`);
    return false;
  } finally {
    if (locked) releaseUsageLock();
  }
}

function migrateLegacyLayout() {
  let ok = true;
  for (const sessionId of Object.keys(store.sessions)) {
    if (!flushSession(sessionId)) {
      ok = false;
      break;
    }
  }
  if (!ok) return;
  try {
    writeJsonAtomic(usageFile, { version: STORE_VERSION, ...store.usage });
  } catch (error) {
    ctxRef?.log?.warn?.(`zcode-token-speed legacy migration failed: ${error?.message ?? String(error)}`);
    return;
  }
  try {
    if (fs.existsSync(legacyStoreFile)) {
      fs.renameSync(legacyStoreFile, path.join(dataDir, LEGACY_BACKUP_FILE));
    }
  } catch (error) {
    ctxRef?.log?.warn?.(`zcode-token-speed legacy backup failed: ${error?.message ?? String(error)}`);
  }
  ctxRef?.log?.info?.("zcode-token-speed migrated stats.json to usage.json + sessions/");
}

function clearSaveTimer() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushPendingSaves();
  }, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

function markSaveNeeded(sessionId) {
  if (sessionId) dirtySessions.add(sessionId);
  usageDirty = true;
  scheduleSave();
}

function pruneSessions() {
  const ids = Object.keys(store.sessions);
  if (ids.length <= MAX_SESSIONS) return;
  ids.sort((a, b) => {
    const la = store.sessions[a]?.rounds.at(-1)?.finishedAt ?? 0;
    const lb = store.sessions[b]?.rounds.at(-1)?.finishedAt ?? 0;
    return lb - la;
  });
  for (const id of ids.slice(MAX_SESSIONS)) {
    delete store.sessions[id];
    dirtySessions.delete(id);
    try {
      fs.rmSync(sessionFilePath(id), { force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

function flushPendingSaves(force = false) {
  clearSaveTimer();
  pruneSessions();
  for (const sessionId of [...dirtySessions]) {
    if (!store.sessions[sessionId]) {
      dirtySessions.delete(sessionId);
      continue;
    }
    if (flushSession(sessionId)) dirtySessions.delete(sessionId);
  }
  if (usageDirty || usageDelta.totalRounds > 0) {
    flushUsage(force);
  }
  if (usageDirty || dirtySessions.size > 0) scheduleSave();
}

function refreshUsageFromDisk() {
  const disk = readUsageFile();
  if (!disk) return;
  store.usage = normalizeUsage(mergeUsageInto(disk, usageDelta), store.sessions);
}

function loadStore() {
  store = { version: STORE_VERSION, sessions: {}, usage: createEmptyUsage() };
  usageDelta = createEmptyUsage();
  usageDirty = false;
  dirtySessions.clear();
  clearSaveTimer();

  try {
    fs.mkdirSync(sessionsDir, { recursive: true });
  } catch (error) {
    ctxRef?.log?.warn?.(`zcode-token-speed sessions dir error: ${error?.message ?? String(error)}`);
  }

  try {
    for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const loaded = readSessionFile(path.join(sessionsDir, entry.name));
      if (loaded && loaded.rounds.length > 0) {
        store.sessions[loaded.sessionId] = { rounds: loaded.rounds };
      }
    }
  } catch (error) {
    ctxRef?.log?.warn?.(`zcode-token-speed sessions load failed: ${error?.message ?? String(error)}`);
  }

  const usageLoaded = readUsageFile();
  if (usageLoaded) {
    store.usage = usageLoaded;
    return;
  }

  const legacy = readLegacyStatsFile();
  if (legacy) {
    store.sessions = legacy.sessions;
    store.usage = legacy.usage;
    migrateLegacyLayout();
    return;
  }

  if (Object.keys(store.sessions).length > 0) {
    store.usage = buildUsageFromSessions(store.sessions);
    usageDirty = true;
    scheduleSave();
  }
}

function ensureRounds(sessionId) {
  const session = (store.sessions[sessionId] ??= { rounds: [] });
  if (!Array.isArray(session.rounds)) session.rounds = [];
  return session.rounds;
}

function hasRound(sessionId, requestId) {
  return store.sessions[sessionId]?.rounds?.some((r) => r.requestId === requestId) ?? false;
}

function updateSlot(sessionId, text, tooltip) {
  if (!ctxRef) return;
  try {
    const patch = { text, tooltip, visible: true };
    if (sessionId) ctxRef.slots.update("tps", patch, { sessionId });
    else ctxRef.slots.update("tps", patch);
  } catch (error) {
    ctxRef?.log?.warn?.(`zcode-token-speed slot update failed: ${error?.message ?? String(error)}`);
  }
}

function clearIdle(sessionId) {
  const timer = idleTimers.get(sessionId);
  if (timer) {
    clearTimeout(timer);
    idleTimers.delete(sessionId);
  }
}

function scheduleIdle(sessionId) {
  clearIdle(sessionId);
  const timer = setTimeout(() => {
    idleTimers.delete(sessionId);
    if (!currentBySession.has(sessionId)) return;
    currentBySession.delete(sessionId);
    updateSlot(sessionId, IDLE_TEXT, IDLE_TOOLTIP);
  }, STREAM_IDLE_RESET_MS);
  timer.unref?.();
  idleTimers.set(sessionId, timer);
}

function handleStreaming(sessionId, event, speed) {
  const requestId = String(event.requestId);
  if (hasRound(sessionId, requestId)) return;

  const previous = currentBySession.get(sessionId);
  if (previous?.requestId !== requestId) clearIdle(sessionId);

  const current = {
    requestId,
    avgTps: speed,
    ttftMs: Number.isFinite(event.timeToFirstTokenMs) ? event.timeToFirstTokenMs : null,
    outputTokens: Number.isFinite(event.outputTokens) ? event.outputTokens : null,
    model: modelLabel(event.model),
    provider: providerLabel(event.model),
    updatedAt: Date.now(),
  };
  currentBySession.set(sessionId, current);

  const label = formatSlotSpeed(speed);
  if (label !== null) {
    updateSlot(sessionId, `${label} tok/s`, "实时平均输出速度 · 点击查看统计");
  }
  scheduleIdle(sessionId);
}

function handleFinal(sessionId, event, speed) {
  const requestId = String(event.requestId);
  if (!hasRound(sessionId, requestId)) {
    const rounds = ensureRounds(sessionId);
    const round = {
      requestId,
      avgTps: speed,
      ttftMs: Number.isFinite(event.timeToFirstTokenMs) ? event.timeToFirstTokenMs : null,
      outputTokens: Number.isFinite(event.outputTokens) ? event.outputTokens : null,
      model: modelLabel(event.model),
      provider: providerLabel(event.model),
      finishedAt: Date.now(),
    };
    rounds.push(round);
    if (rounds.length > MAX_ROUNDS_PER_SESSION) {
      rounds.splice(0, rounds.length - MAX_ROUNDS_PER_SESSION);
    }
    addRoundToUsage(store.usage, round);
    addRoundToUsage(usageDelta, round);
    markSaveNeeded(sessionId);
  }

  const current = currentBySession.get(sessionId);
  if (current?.requestId === requestId) {
    currentBySession.delete(sessionId);
    clearIdle(sessionId);
    updateSlot(sessionId, IDLE_TEXT, IDLE_TOOLTIP);
  } else if (!current) {
    updateSlot(sessionId, IDLE_TEXT, IDLE_TOOLTIP);
  }
}

function toPublicRound(round) {
  return {
    requestId: round.requestId,
    avgTps: round.avgTps,
    ttftMs: round.ttftMs ?? null,
    outputTokens: round.outputTokens ?? null,
    model: round.model ?? null,
    provider: round.provider ?? null,
    finishedAt: round.finishedAt ?? null,
  };
}

function toBreakdownStat(model, provider, bucket, totalTokens) {
  const tokens = Number.isFinite(bucket.tokens) ? bucket.tokens : 0;
  return {
    model,
    provider,
    rounds: Number.isFinite(bucket.rounds) ? bucket.rounds : 0,
    tokens,
    share: totalTokens > 0 ? tokens / totalTokens : 0,
    avgTps:
      Number.isFinite(bucket.tpsCount) && bucket.tpsCount > 0 && Number.isFinite(bucket.tpsSum)
        ? bucket.tpsSum / bucket.tpsCount
        : null,
    avgTtftMs:
      Number.isFinite(bucket.ttftCount) && bucket.ttftCount > 0 && Number.isFinite(bucket.ttftSum)
        ? bucket.ttftSum / bucket.ttftCount
        : null,
  };
}

function compareBreakdownStats(a, b) {
  return (
    b.tokens - a.tokens ||
    b.rounds - a.rounds ||
    String(a.model ?? "").localeCompare(String(b.model ?? "")) ||
    String(a.provider ?? "").localeCompare(String(b.provider ?? ""))
  );
}

function mergeBucket(target, source) {
  target.rounds += source.rounds;
  target.tokens += source.tokens;
  target.tpsSum += source.tpsSum;
  target.tpsCount += source.tpsCount;
  target.ttftSum += source.ttftSum;
  target.ttftCount += source.ttftCount;
}

function withProviderNames(breakdown) {
  if (!breakdown || typeof breakdown !== "object") return { byModel: [], byProvider: [], byCombo: [] };
  return {
    byModel: Array.isArray(breakdown.byModel) ? breakdown.byModel.map(withProviderName) : [],
    byProvider: Array.isArray(breakdown.byProvider) ? breakdown.byProvider.map(withProviderName) : [],
    byCombo: Array.isArray(breakdown.byCombo) ? breakdown.byCombo.map(withProviderName) : [],
  };
}

function summarizeAllSessions() {
  const usage = store.usage && typeof store.usage === "object" ? store.usage : createEmptyUsage();
  const totalTokens = Number.isFinite(usage.totalTokens) ? usage.totalTokens : 0;
  const totalRounds = Number.isFinite(usage.totalRounds) ? usage.totalRounds : 0;
  const byModel = [];
  const providerBuckets = new Map();
  const providerModels = new Map();
  const byCombo = [];

  for (const [model, item] of Object.entries(usage.models ?? {})) {
    if (!item || typeof item !== "object") continue;
    const modelBucket = normalizeBucket(item);
    if (!modelBucket) continue;

    const providerEntries =
      item.providers && typeof item.providers === "object" ? Object.entries(item.providers) : [];
    const validEntries = providerEntries
      .map(([provider, raw]) => [provider, normalizeBucket(raw)])
      .filter(([, bucket]) => bucket !== null);

    if (validEntries.length === 0) {
      // Legacy usage row without a provider breakdown: treat it as an unknown provider.
      const fallback = normalizeBucket(item);
      if (fallback) {
        byCombo.push(toBreakdownStat(model, UNKNOWN_PROVIDER, fallback, totalTokens));
        let providerBucket = providerBuckets.get(UNKNOWN_PROVIDER);
        if (!providerBucket) {
          providerBucket = createBucket();
          providerBuckets.set(UNKNOWN_PROVIDER, providerBucket);
        }
        mergeBucket(providerBucket, fallback);
        if (!providerModels.has(UNKNOWN_PROVIDER)) providerModels.set(UNKNOWN_PROVIDER, new Set());
        providerModels.get(UNKNOWN_PROVIDER).add(model);
      }
    } else {
      for (const [provider, bucket] of validEntries) {
        byCombo.push(toBreakdownStat(model, provider, bucket, totalTokens));
        let providerBucket = providerBuckets.get(provider);
        if (!providerBucket) {
          providerBucket = createBucket();
          providerBuckets.set(provider, providerBucket);
        }
        mergeBucket(providerBucket, bucket);
        if (!providerModels.has(provider)) providerModels.set(provider, new Set());
        providerModels.get(provider).add(model);
      }
    }

    const modelRow = toBreakdownStat(model, null, modelBucket, totalTokens);
    modelRow.providerCount = validEntries.length || 1;
    byModel.push(modelRow);
  }

  const byProvider = [...providerBuckets.entries()].map(([provider, bucket]) => {
    const row = toBreakdownStat(null, provider, bucket, totalTokens);
    row.modelCount = providerModels.get(provider)?.size ?? 0;
    return row;
  });

  byModel.sort(compareBreakdownStats);
  byProvider.sort(compareBreakdownStats);
  byCombo.sort(compareBreakdownStats);
  return { totalTokens, totalRounds, breakdown: { byModel, byProvider, byCombo } };
}

function findFallbackSessionId() {
  let active = null;
  for (const [sessionId, cur] of currentBySession) {
    if (!active || cur.updatedAt > active.updatedAt) active = { sessionId, updatedAt: cur.updatedAt };
  }
  if (active) return active.sessionId;

  let latest = null;
  for (const [sessionId, session] of Object.entries(store.sessions)) {
    const last = session?.rounds?.at(-1);
    if (last && (!latest || last.finishedAt > latest.finishedAt)) {
      latest = { sessionId, finishedAt: last.finishedAt };
    }
  }
  return latest?.sessionId ?? null;
}

function summarizeRounds(rounds) {
  let totalTokens = 0;
  let totalRounds = 0;
  const byModelBuckets = new Map();
  const byProviderBuckets = new Map();
  const byComboBuckets = new Map();
  const modelProviders = new Map();
  const providerModels = new Map();

  for (const round of rounds) {
    totalRounds += 1;
    const tokens = Number.isFinite(round.outputTokens) && round.outputTokens > 0 ? round.outputTokens : 0;
    totalTokens += tokens;
    const model = roundModelKey(round);
    const provider = roundProviderKey(round);

    let modelBucket = byModelBuckets.get(model);
    if (!modelBucket) {
      modelBucket = createBucket();
      byModelBuckets.set(model, modelBucket);
    }
    addToBucket(modelBucket, round, tokens);
    if (!modelProviders.has(model)) modelProviders.set(model, new Set());
    modelProviders.get(model).add(provider);

    let providerBucket = byProviderBuckets.get(provider);
    if (!providerBucket) {
      providerBucket = createBucket();
      byProviderBuckets.set(provider, providerBucket);
    }
    addToBucket(providerBucket, round, tokens);
    if (!providerModels.has(provider)) providerModels.set(provider, new Set());
    providerModels.get(provider).add(model);

    const comboKey = `${model}\u0000${provider}`;
    let comboBucket = byComboBuckets.get(comboKey);
    if (!comboBucket) {
      comboBucket = { model, provider, ...createBucket() };
      byComboBuckets.set(comboKey, comboBucket);
    }
    addToBucket(comboBucket, round, tokens);
  }

  const byModel = [...byModelBuckets.entries()].map(([model, bucket]) => {
    const row = toBreakdownStat(model, null, bucket, totalTokens);
    row.providerCount = modelProviders.get(model)?.size ?? 0;
    return row;
  });
  const byProvider = [...byProviderBuckets.entries()].map(([provider, bucket]) => {
    const row = toBreakdownStat(null, provider, bucket, totalTokens);
    row.modelCount = providerModels.get(provider)?.size ?? 0;
    return row;
  });
  const byCombo = [...byComboBuckets.values()].map((item) =>
    toBreakdownStat(item.model, item.provider, item, totalTokens)
  );

  byModel.sort(compareBreakdownStats);
  byProvider.sort(compareBreakdownStats);
  byCombo.sort(compareBreakdownStats);
  return { totalTokens, totalRounds, breakdown: { byModel, byProvider, byCombo } };
}

function listRecentAllRounds(limit) {
  const all = [];
  for (const [sessionId, session] of Object.entries(store.sessions)) {
    for (const round of session?.rounds ?? []) {
      all.push({ ...toPublicRound(round), sessionId });
    }
  }
  all.sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
  return all.slice(0, limit);
}

function getStats(requestedSessionId, requestedLimit = DEFAULT_HISTORY_LIMIT) {
  const historyLimit = Number.isFinite(requestedLimit)
    ? Math.min(MAX_ROUNDS_PER_SESSION, Math.max(0, Math.floor(requestedLimit)))
    : DEFAULT_HISTORY_LIMIT;
  const globalSummary = summarizeAllSessions();
  const all = {
    total: { tokens: globalSummary.totalTokens, rounds: globalSummary.totalRounds },
    breakdown: withProviderNames(globalSummary.breakdown),
    history: listRecentAllRounds(GLOBAL_HISTORY_LIMIT).map(withProviderName),
    totalRounds: globalSummary.totalRounds,
    shownRounds: Math.min(GLOBAL_HISTORY_LIMIT, globalSummary.totalRounds),
  };

  const sessionId = requestedSessionId || findFallbackSessionId();
  if (!sessionId) {
    return {
      ok: true,
      sessionId: null,
      latest: null,
      current: {
        total: { tokens: 0, rounds: 0 },
        breakdown: { byModel: [], byProvider: [], byCombo: [] },
        history: [],
        totalRounds: 0,
        loadedRounds: 0,
        hasMore: false,
        limit: historyLimit,
      },
      all,
    };
  }

  const current = currentBySession.get(sessionId);
  const rounds = [...(store.sessions[sessionId]?.rounds ?? [])].reverse();
  const summary = summarizeRounds(rounds);
  const history = rounds.slice(0, historyLimit).map(toPublicRound).map(withProviderName);

  let latest = null;
  if (current) {
    latest = withProviderName({
      live: true,
      requestId: current.requestId,
      avgTps: current.avgTps,
      ttftMs: current.ttftMs,
      outputTokens: current.outputTokens,
      model: current.model,
      provider: current.provider,
      finishedAt: null,
    });
  } else if (rounds.length > 0) {
    latest = { live: false, ...withProviderName(toPublicRound(rounds[0])) };
  }

  return {
    ok: true,
    sessionId,
    latest,
    current: {
      total: { tokens: summary.totalTokens, rounds: summary.totalRounds },
      breakdown: withProviderNames(summary.breakdown),
      history,
      totalRounds: rounds.length,
      loadedRounds: history.length,
      hasMore: history.length < rounds.length,
      limit: historyLimit,
    },
    all,
  };
}

export async function activate(ctx) {
  ctxRef = ctx;
  dataDir = resolveDataDir(ctx);
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch {
    // ignore; writes will report the error
  }
  usageFile = path.join(dataDir, USAGE_FILE);
  sessionsDir = path.join(dataDir, SESSIONS_DIR);
  legacyStoreFile = path.join(dataDir, LEGACY_STORE_FILE);
  lockFile = path.join(dataDir, LOCK_FILE);
  loadStore();
  ctx.log.info(`zcode-token-speed activated data=${dataDir}`);
  void refreshProviderNames();

  // App-wide default: idle shows a dash, never the previous round's speed.
  updateSlot(null, IDLE_TEXT, IDLE_TOOLTIP);

  ctx.views.register("history", {
    entry: "./view.html",
    onDidOpen() {
      ctx.log.info("zcode-token-speed history view opened");
      refreshUsageFromDisk();
      void refreshProviderNames();
    },
    tools: {
      get_stats: {
        description: "Return token speed and token usage statistics for the current session and all sessions.",
        inputSchema: {
          type: "object",
          properties: {
            currentLimit: { type: "integer", minimum: 1, maximum: 500 },
          },
        },
        run(args, call) {
          const view = call?.view && typeof call.view === "object" ? call.view : call;
          const scope = view?.scope;
          const sessionId =
            scope?.kind === "session" && typeof scope.sessionId === "string"
              ? scope.sessionId
              : typeof view?.sessionId === "string"
                ? view.sessionId
                : null;
          const limit = Number.isFinite(args?.currentLimit) ? args.currentLimit : DEFAULT_HISTORY_LIMIT;
          return getStats(sessionId, limit);
        },
      },
    },
  });

  ctx.commands.register("open-history", async (arg) => {
    const scope = arg?.scope;
    const sessionId = scope?.kind === "session" && typeof scope.sessionId === "string" ? scope.sessionId : undefined;
    try {
      await ctx.views.open("history", sessionId ? { sessionId } : undefined);
    } catch (error) {
      ctx.log.warn(`zcode-token-speed open view failed: ${error?.message ?? String(error)}`);
    }
  });

  ctx.models.onDidGenerate(
    (event) => {
      if (!event?.sessionId || !event?.requestId) return;
      const speed = Number(event.outputTokensPerSecond);
      if (!Number.isFinite(speed) || speed < 0) return;

      if (event.phase === "final") {
        handleFinal(event.sessionId, event, speed);
      } else {
        handleStreaming(event.sessionId, event, speed);
      }
    },
    (error) => {
      ctx.log.warn(`models.onDidGenerate failed: ${error?.message ?? String(error)}`);
    }
  );
}

export async function deactivate() {
  for (const timer of idleTimers.values()) clearTimeout(timer);
  idleTimers.clear();
  flushPendingSaves(true);
  ctxRef = null;
}
