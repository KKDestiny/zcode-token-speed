import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_ROUNDS_PER_SESSION = 500;
const MAX_SESSIONS = 200;
const DEFAULT_HISTORY_LIMIT = 20;
const GLOBAL_HISTORY_LIMIT = 20;
const STREAM_IDLE_RESET_MS = 15_000;
const IDLE_TEXT = "—";
const IDLE_TOOLTIP = "点击查看输出速度统计";

let ctxRef = null;
let dataDir = "";
let statsFile = "";
let store = { version: 2, sessions: {}, usage: { totalTokens: 0, totalRounds: 0, models: {} } };
/** @type {Map<string, {requestId:string, avgTps:number, ttftMs:number|null, outputTokens:number|null, model:string|null, provider:string|null, updatedAt:number}>} */
const currentBySession = new Map();
/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const idleTimers = new Map();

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

function resolveDataDir(ctx) {
  const p = ctx?.extension?.dataPath;
  if (typeof p === "string" && p.trim()) return p.trim();
  // Fallback mirrors the host layout: <name>@<marketplace>, e.g. zcode-token-speed@inline.
  const id = ctx?.extension?.id;
  const pluginId = typeof id === "string" && id.trim() ? id.trim() : "zcode-token-speed@inline";
  return path.join(os.homedir(), ".zcode", "cli", "plugins", "data", pluginId);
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

  const key = typeof round.model === "string" && round.model.trim() ? round.model.trim() : "未知模型";
  let item = usage.models[key];
  if (!item || typeof item !== "object") {
    item = { rounds: 0, tokens: 0, tpsSum: 0, tpsCount: 0, ttftSum: 0, ttftCount: 0 };
    usage.models[key] = item;
  }
  item.rounds = (Number.isFinite(item.rounds) ? item.rounds : 0) + 1;
  item.tokens = (Number.isFinite(item.tokens) ? item.tokens : 0) + tokens;
  if (Number.isFinite(round.avgTps)) {
    item.tpsSum = (Number.isFinite(item.tpsSum) ? item.tpsSum : 0) + round.avgTps;
    item.tpsCount = (Number.isFinite(item.tpsCount) ? item.tpsCount : 0) + 1;
  }
  if (Number.isFinite(round.ttftMs)) {
    item.ttftSum = (Number.isFinite(item.ttftSum) ? item.ttftSum : 0) + round.ttftMs;
    item.ttftCount = (Number.isFinite(item.ttftCount) ? item.ttftCount : 0) + 1;
  }
}

function buildUsageFromSessions(sessions) {
  const usage = createEmptyUsage();
  for (const session of Object.values(sessions)) {
    for (const round of session?.rounds ?? []) addRoundToUsage(usage, round);
  }
  return usage;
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
    if (!item || typeof item !== "object") continue;
    const rounds = Number.isFinite(item.rounds) && item.rounds >= 0 ? item.rounds : 0;
    const tokens = Number.isFinite(item.tokens) && item.tokens >= 0 ? item.tokens : 0;
    const tpsCount = Number.isFinite(item.tpsCount) && item.tpsCount >= 0 ? item.tpsCount : 0;
    const ttftCount = Number.isFinite(item.ttftCount) && item.ttftCount >= 0 ? item.ttftCount : 0;
    models[model] = {
      rounds,
      tokens,
      tpsSum: Number.isFinite(item.tpsSum) ? item.tpsSum : 0,
      tpsCount,
      ttftSum: Number.isFinite(item.ttftSum) ? item.ttftSum : 0,
      ttftCount,
    };
  }
  return {
    totalTokens: Math.max(0, raw.totalTokens),
    totalRounds: Math.max(0, raw.totalRounds),
    models,
  };
}

function loadStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(statsFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || !parsed.sessions || typeof parsed.sessions !== "object") {
      store = { version: 2, sessions: {}, usage: createEmptyUsage() };
      return;
    }
    const sessions = {};
    for (const [sessionId, value] of Object.entries(parsed.sessions)) {
      if (!sessionId || !value || !Array.isArray(value.rounds)) continue;
      const rounds = value.rounds
        .filter(
          (r) =>
            r &&
            typeof r === "object" &&
            typeof r.requestId === "string" &&
            Number.isFinite(r.avgTps) &&
            r.avgTps >= 0
        )
        .map((r) => ({
          requestId: r.requestId,
          avgTps: r.avgTps,
          ttftMs: Number.isFinite(r.ttftMs) && r.ttftMs >= 0 ? r.ttftMs : null,
          outputTokens: Number.isFinite(r.outputTokens) && r.outputTokens >= 0 ? r.outputTokens : null,
          model: typeof r.model === "string" ? r.model : null,
          provider: typeof r.provider === "string" ? r.provider : null,
          finishedAt: Number.isFinite(r.finishedAt) ? r.finishedAt : 0,
        }))
        .slice(-MAX_ROUNDS_PER_SESSION);
      if (rounds.length > 0) sessions[sessionId] = { rounds };
    }
    store = {
      version: 2,
      sessions,
      usage: normalizeUsage(parsed.usage, sessions),
    };
  } catch {
    store = { version: 2, sessions: {}, usage: createEmptyUsage() };
  }
}

function pruneSessions() {
  const ids = Object.keys(store.sessions);
  if (ids.length <= MAX_SESSIONS) return;
  ids.sort((a, b) => {
    const la = store.sessions[a]?.rounds.at(-1)?.finishedAt ?? 0;
    const lb = store.sessions[b]?.rounds.at(-1)?.finishedAt ?? 0;
    return lb - la;
  });
  for (const id of ids.slice(MAX_SESSIONS)) delete store.sessions[id];
}

function saveStore() {
  try {
    pruneSessions();
    const tmp = `${statsFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
    fs.renameSync(tmp, statsFile);
  } catch (error) {
    ctxRef?.log?.warn?.(`zcode-token-speed save failed: ${error?.message ?? String(error)}`);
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
    saveStore();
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

function summarizeAllSessions() {
  const usage = store.usage && typeof store.usage === "object" ? store.usage : createEmptyUsage();
  const totalTokens = Number.isFinite(usage.totalTokens) ? usage.totalTokens : 0;
  const totalRounds = Number.isFinite(usage.totalRounds) ? usage.totalRounds : 0;
  const models = Object.entries(usage.models ?? {})
    .filter(([, item]) => item && typeof item === "object")
    .map(([model, m]) => ({
      model,
      rounds: Number.isFinite(m.rounds) ? m.rounds : 0,
      tokens: Number.isFinite(m.tokens) ? m.tokens : 0,
      share: totalTokens > 0 ? (Number.isFinite(m.tokens) ? m.tokens : 0) / totalTokens : 0,
      avgTps: Number.isFinite(m.tpsCount) && m.tpsCount > 0 && Number.isFinite(m.tpsSum) ? m.tpsSum / m.tpsCount : null,
      avgTtftMs:
        Number.isFinite(m.ttftCount) && m.ttftCount > 0 && Number.isFinite(m.ttftSum) ? m.ttftSum / m.ttftCount : null,
    }))
    .sort((a, b) => b.tokens - a.tokens || b.rounds - a.rounds || a.model.localeCompare(b.model));

  return { totalTokens, totalRounds, models };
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
  const byModel = new Map();

  for (const round of rounds) {
    totalRounds += 1;
    const tokens = Number.isFinite(round.outputTokens) && round.outputTokens > 0 ? round.outputTokens : 0;
    totalTokens += tokens;
    const key = typeof round.model === "string" && round.model.trim() ? round.model.trim() : "未知模型";
    let item = byModel.get(key);
    if (!item) {
      item = { model: key, rounds: 0, tokens: 0, tpsSum: 0, tpsCount: 0, ttftSum: 0, ttftCount: 0 };
      byModel.set(key, item);
    }
    item.rounds += 1;
    item.tokens += tokens;
    if (Number.isFinite(round.avgTps)) {
      item.tpsSum += round.avgTps;
      item.tpsCount += 1;
    }
    if (Number.isFinite(round.ttftMs)) {
      item.ttftSum += round.ttftMs;
      item.ttftCount += 1;
    }
  }

  const models = [...byModel.values()]
    .map((m) => ({
      model: m.model,
      rounds: m.rounds,
      tokens: m.tokens,
      share: totalTokens > 0 ? m.tokens / totalTokens : 0,
      avgTps: m.tpsCount > 0 ? m.tpsSum / m.tpsCount : null,
      avgTtftMs: m.ttftCount > 0 ? m.ttftSum / m.ttftCount : null,
    }))
    .sort((a, b) => b.tokens - a.tokens || b.rounds - a.rounds || a.model.localeCompare(b.model));

  return { totalTokens, totalRounds, models };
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
    models: globalSummary.models,
    history: listRecentAllRounds(GLOBAL_HISTORY_LIMIT),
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
        models: [],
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
  const history = rounds.slice(0, historyLimit).map(toPublicRound);

  let latest = null;
  if (current) {
    latest = {
      live: true,
      requestId: current.requestId,
      avgTps: current.avgTps,
      ttftMs: current.ttftMs,
      outputTokens: current.outputTokens,
      model: current.model,
      provider: current.provider,
      finishedAt: null,
    };
  } else if (rounds.length > 0) {
    latest = { live: false, ...toPublicRound(rounds[0]) };
  }

  return {
    ok: true,
    sessionId,
    latest,
    current: {
      total: { tokens: summary.totalTokens, rounds: summary.totalRounds },
      models: summary.models,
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
  statsFile = path.join(dataDir, "stats.json");
  loadStore();
  ctx.log.info(`zcode-token-speed activated data=${statsFile}`);

  // App-wide default: idle shows a dash, never the previous round's speed.
  updateSlot(null, IDLE_TEXT, IDLE_TOOLTIP);

  ctx.views.register("history", {
    entry: "./view.html",
    onDidOpen() {
      ctx.log.info("zcode-token-speed history view opened");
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
  saveStore();
  ctxRef = null;
}
