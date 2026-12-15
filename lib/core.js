import { SITES, DEFAULT_SITE_ID, getSite, findSiteByUrl } from "./sites.js";
import { normalizeQuotaRecords } from "./quota-ledger.js";
import { t, getLocale } from "./i18n.js";

export { SITES, DEFAULT_SITE_ID, getSite, findSiteByUrl };
export const SITE = getSite(DEFAULT_SITE_ID).origin;
export const TIME_ZONE = "Asia/Shanghai";
export const STORAGE_KEY = "publicApiCheckinState";
export const CREDENTIALS_KEY = "publicApiSiteCredentials";
export const DEFAULT_SITE_ENABLED = Object.freeze(Object.fromEntries(SITES.map(site => [site.id, false])));
export const DEFAULT_SITE_ORDER = Object.freeze(SITES.map(site => site.id));
export const SUPPORTED_LOCALES = Object.freeze(["zh-CN", "zh-TW", "en"]);
export const DEFAULT_SETTINGS = Object.freeze({
  siteEnabled: DEFAULT_SITE_ENABLED,
  siteOrder: DEFAULT_SITE_ORDER,
  locale: "zh-CN"
});

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const UTC_OFFSET_HOURS = 8;

export function periodKey(timestamp = Date.now(), resetHour = 0) {
  const safeReset = Number.isInteger(resetHour) && resetHour >= 0 && resetHour < 24 ? resetHour : 0;
  return new Date(timestamp + (UTC_OFFSET_HOURS - safeReset) * HOUR_MS).toISOString().slice(0, 10);
}

export function dayKey(timestamp = Date.now(), siteId) {
  const resetHour = siteId ? getSite(siteId).resetHour : 0;
  return periodKey(timestamp, resetHour);
}

export function normalizeSettings(value = {}) {
  const rawSites = value?.siteEnabled && typeof value.siteEnabled === "object" ? value.siteEnabled : {};
  const siteEnabled = {};
  for (const site of SITES) {
    siteEnabled[site.id] = typeof rawSites[site.id] === "boolean" ? rawSites[site.id] : DEFAULT_SITE_ENABLED[site.id];
  }
  const requestedOrder = Array.isArray(value?.siteOrder) ? value.siteOrder : [];
  const siteOrder = [...new Set(requestedOrder.filter(id => Object.hasOwn(siteEnabled, id)))];
  for (const site of SITES) if (!siteOrder.includes(site.id)) siteOrder.push(site.id);
  return {
    siteEnabled,
    siteOrder,
    locale: SUPPORTED_LOCALES.includes(value?.locale) ? value.locale : "zh-CN"
  };
}

export function emptySiteState() {
  return {
    account: null,
    lastResult: null,
    completed: {},
    history: [],
    quotaRecords: []
  };
}

export function normalizeSiteState(value, siteId = DEFAULT_SITE_ID) {
  const source = value && typeof value === "object" ? value : {};
  // Old OpenMinds checks mistook a missing URL parameter for an expired login.
  // Keep the history entry without blocking another check today.
  const staleLogin = siteId === "openminds" && source.lastResult?.status === "login_required"
    && source.lastResult.messageKey === "res.verifyAccountFailed";
  const history = Array.isArray(source.history)
    ? source.history.slice(0, 100).map(item => item && typeof item === "object" ? { siteId, ...item } : item).filter(Boolean)
    : [];
  return {
    account: source.account ?? null,
    dailyUsage: source.dailyUsage ?? null,
    lastResult: source.lastResult && !staleLogin ? { siteId, ...source.lastResult } : null,
    ...(siteId === "keyruo" ? { platformBalance: source.platformBalance ?? null } : {}),
    completed: source.completed && typeof source.completed === "object" ? { ...source.completed } : {},
    history,
    quotaRecords: normalizeQuotaRecords(source.quotaRecords, history, siteId)
  };
}

export function syncTopLevelAliases(state) {
  const selected = getSite(state.selectedSiteId).id;
  state.selectedSiteId = selected;
  const primary = state.sites[DEFAULT_SITE_ID];
  // Keep top-level aliases mirrored to AnyRouter for seamless v1.x test & state compatibility.
  state.account = primary.account;
  state.lastResult = primary.lastResult;
  state.completed = primary.completed;
  state.history = primary.history;
  state.quotaRecords = primary.quotaRecords;
  return state;
}

export function normalizeState(value) {
  const source = value && typeof value === "object" ? value : {};
  const rawSites = source.sites && typeof source.sites === "object" ? source.sites : {};
  const hasLegacyPrimary = !rawSites[DEFAULT_SITE_ID] && Boolean(
    source.account || source.lastResult
    || (source.completed && Object.keys(source.completed).length)
    || (Array.isArray(source.history) && source.history.length)
    || (Array.isArray(source.quotaRecords) && source.quotaRecords.length)
  );
  const sites = {};
  for (const site of SITES) {
    const raw = site.id === DEFAULT_SITE_ID && hasLegacyPrimary ? source : rawSites[site.id];
    sites[site.id] = normalizeSiteState(raw, site.id);
  }
  const settings = normalizeSettings(source.settings);
  // v3 enabled every site on install. Older releases had fewer sites, so check their saved list.
  if (source.version === 3) {
    const previousIds = Object.keys(source.sites ?? DEFAULT_SITE_ENABLED);
    if (previousIds.length && previousIds.every(id => settings.siteEnabled[id] === true)) {
      settings.siteEnabled = { ...DEFAULT_SITE_ENABLED };
    }
  }
  const state = {
    version: 4,
    selectedSiteId: SITES.some(site => site.id === source.selectedSiteId) ? source.selectedSiteId : DEFAULT_SITE_ID,
    settings,
    sites,
    running: source.running ?? null
  };
  return syncTopLevelAliases(state);
}

export function getSiteState(state, siteId = DEFAULT_SITE_ID) {
  const id = getSite(siteId).id;
  if (state?.sites?.[id]) return state.sites[id];
  if (id === DEFAULT_SITE_ID && state) return state;
  return emptySiteState();
}

export function hasCompleted(state, userId, timestamp = Date.now(), siteId = DEFAULT_SITE_ID) {
  const siteState = getSiteState(state, siteId);
  return Boolean(userId && siteState.completed?.[String(userId)] === dayKey(timestamp, siteId));
}

export function pruneCompleted(completed, timestamp = Date.now(), siteId = DEFAULT_SITE_ID) {
  const cutoff = dayKey(timestamp - 7 * DAY_MS, siteId);
  return Object.fromEntries(Object.entries(completed ?? {}).filter(([, day]) => typeof day === "string" && day >= cutoff));
}

export function formatTime(timestamp, includeDate = false) {
  if (!Number.isFinite(timestamp)) return "—";
  return new Intl.DateTimeFormat(getLocale(), {
    timeZone: TIME_ZONE,
    ...(includeDate ? { month: "2-digit", day: "2-digit" } : {}),
    hour: "2-digit", minute: "2-digit", hour12: false
  }).format(timestamp);
}

export function formatQuota(quota, currency = "USD") {
  if (typeof quota !== "number" || !Number.isFinite(quota)) return "—";
  const amount = quota / 500_000;
  if (currency === "POINTS") {
    const value = new Intl.NumberFormat(getLocale()).format(amount);
    return t("ui.points", { value });
  }
  if (currency === "CNY") {
    return "¥" + new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount);
  }
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(amount);
}

export function formatQuotaChange(quota, currency = "USD") {
  if (typeof quota !== "number" || !Number.isFinite(quota)) return "—";
  const sign = quota > 0 ? "+" : quota < 0 ? "−" : "";
  return sign + formatQuota(Math.abs(quota), currency);
}

export function isSiteUrl(value, siteId) {
  const matched = findSiteByUrl(value);
  if (!matched) return false;
  return siteId ? matched.id === getSite(siteId).id : true;
}
