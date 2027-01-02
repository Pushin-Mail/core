import { tenantScopeKey } from "./context.js";
import { truncateText } from "./notification-format.js";
import { resolveStore } from "./store.js";
import { createKeyedAlertHistory, createSqlAlertHistory } from "./stores/alert-history.js";
import { createSqlDriver } from "./stores/sql.js";

export const ALERT_HISTORY_LIMIT = 200;
export const ALERT_PAGE_LIMIT = 50;
const PREVIEW_LENGTH = 200;
const MAX_BODY_LENGTH = 20000;
const MAX_ID_LENGTH = 256;
const MAX_ID_BYTES = 480;
const MAX_TIMESTAMP = 9999999999999;
const ALERT_ID_PATTERN = /^al_\d{13}_[a-f0-9]{16}$/;
const ALERT_HISTORY_MODES = new Set(["auto", "sent", "all", "off"]);

export const normalizeAlertHistoryMode = (value) => (ALERT_HISTORY_MODES.has(String(value)) ? String(value) : "auto");

export function createAlertId(nowMs = Date.now()) {
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `al_${String(MAX_TIMESTAMP - nowMs).padStart(13, "0")}_${suffix}`;
}

const text = (value, maxLength) => truncateText(value, maxLength);
function identifier(value) {
  if (!value) return null;
  const encoder = new TextEncoder();
  let id = String(value).slice(0, MAX_ID_LENGTH);
  while (encoder.encode(JSON.stringify(id)).length > MAX_ID_BYTES) id = id.slice(0, -1);
  return id;
}

function resolveAlertPriority(payload) {
  if (Number.isFinite(payload.triagePriority)) return payload.triagePriority;
  return Number(payload.priority) >= 1 ? 2 : 1;
}

export function buildMobileAlert(payload) {
  return {
    alertId: payload.alertId || createAlertId(),
    sentAt: payload.sentAt || new Date().toISOString(),
    sourceKind: payload.sourceKind || "notification",
    title: text(payload.title, 300),
    subtitle: text(payload.subtitle, 300),
    body: text(payload.body ?? payload.message, MAX_BODY_LENGTH),
    summary: text(payload.summary, 2000),
    reason: text(payload.reason, 2000),
    accountType: text(payload.accountType || "OTHER", 40),
    priority: resolveAlertPriority(payload),
    categoryId: identifier(payload.categoryId),
    quietHoursOverride: Boolean(payload.quietHoursOverride),
    isUrgent: Boolean(payload.isUrgent),
    summarized: Boolean(payload.summarized),
    groupKey: identifier(payload.groupKey),
    conversationId: identifier(payload.conversationId),
    collapseId: identifier(payload.collapseId)
  };
}

function resolveAlertHistory(env) {
  const store = resolveStore(env);
  if (!store) return null;
  const backend = store.alertHistory
    || (typeof store.db?.prepare === "function" ? createSqlAlertHistory(createSqlDriver(store.db, "sqlite")) : createKeyedAlertHistory(env, store));
  return { backend, limitedWrites: store.limitedWrites === true };
}

const historyScope = (tenant) => tenantScopeKey(tenant, "alert");

export async function recordAlert(env, tenant, settings, payload, suppressedReason = "") {
  try {
    const mode = normalizeAlertHistoryMode(settings?.alertHistory);
    if (mode === "off") return false;
    const history = resolveAlertHistory(env);
    if (!history) return false;
    if (suppressedReason && (mode === "sent" || (mode === "auto" && history.limitedWrites))) return false;
    const alert = buildMobileAlert(payload);
    const scope = historyScope(tenant);
    await history.backend.add(scope, {
      type: "alert",
      ...alert,
      body: suppressedReason ? text(alert.body, PREVIEW_LENGTH) : alert.body,
      suppressed: Boolean(suppressedReason),
      suppressedReason: suppressedReason || null
    });
    await history.backend.prune(scope, ALERT_HISTORY_LIMIT).catch((err) => console.error("Alert history cleanup failed:", err));
    return true;
  } catch (err) {
    console.error("Alert history save failed:", err);
    return false;
  }
}

export async function clearAlertHistory(env, tenant) {
  await resolveAlertHistory(env)?.backend.clear(historyScope(tenant));
}

function decodeCursor(cursor) {
  if (!cursor) return "";
  try {
    const id = atob(cursor);
    if (ALERT_ID_PATTERN.test(id)) return id;
  } catch {
    void 0;
  }
  throw Object.assign(new Error("Invalid cursor"), { statusCode: 400, code: "invalid_cursor" });
}

export async function listAlerts(env, tenant, { cursor = "", limit = ALERT_PAGE_LIMIT } = {}) {
  const after = decodeCursor(cursor);
  const history = resolveAlertHistory(env);
  if (!history) return { alerts: [], nextCursor: null };
  const page = await history.backend.list(historyScope(tenant), after, Math.min(limit, ALERT_PAGE_LIMIT));
  return {
    alerts: page.entries.map((entry) => ({ ...entry, body: text(entry.body, PREVIEW_LENGTH) })),
    nextCursor: page.next ? btoa(page.next) : null
  };
}

export async function getAlert(env, tenant, alertId) {
  const history = ALERT_ID_PATTERN.test(alertId) ? resolveAlertHistory(env) : null;
  return history ? history.backend.get(historyScope(tenant), alertId) : null;
}
