import zhCN from "./locales/zh-CN.js";
import zhTW from "./locales/zh-TW.js";
import en from "./locales/en.js";

const catalogs = Object.freeze({ "zh-CN": zhCN, "zh-TW": zhTW, en });
let activeLocale = "zh-CN";

export function setLocale(locale) {
  activeLocale = Object.hasOwn(catalogs, locale) ? locale : "zh-CN";
  return activeLocale;
}

export function getLocale() {
  return activeLocale;
}

function lookupPath(catalog, key) {
  const parts = String(key).split(".");
  let current = catalog;
  for (const part of parts) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return typeof current === "string" ? current : undefined;
}

export function interpolate(template, values = {}) {
  return String(template).replace(/\{(\w+)\}/g, (_, key) => (
    Object.hasOwn(values, key) ? String(values[key]) : `{${key}}`
  ));
}

export function t(key, values = {}) {
  const template = lookupPath(catalogs[activeLocale], key) ?? lookupPath(zhCN, key);
  if (template === undefined) return String(key);
  return interpolate(template, values);
}

export function localizeSiteName(siteOrId) {
  const id = typeof siteOrId === "string" ? siteOrId : siteOrId?.id;
  const fallback = typeof siteOrId === "object" && siteOrId?.name ? siteOrId.name : String(id || "");
  return lookupPath(catalogs[activeLocale], `sites.${id}.name`) ?? lookupPath(zhCN, `sites.${id}.name`) ?? fallback;
}

export function localizeSiteScheduleNote(siteOrId) {
  const id = typeof siteOrId === "string" ? siteOrId : siteOrId?.id;
  const fallback = typeof siteOrId === "object" && siteOrId?.scheduleNote ? siteOrId.scheduleNote : "";
  return lookupPath(catalogs[activeLocale], `sites.${id}.scheduleNote`) ?? lookupPath(zhCN, `sites.${id}.scheduleNote`) ?? fallback;
}

export function formatResultMessage(result) {
  if (!result || typeof result !== "object") return t("res.unconfirmedResult");
  const key = typeof result.messageKey === "string" ? result.messageKey : "";
  const rawParams = result.messageParams && typeof result.messageParams === "object" ? result.messageParams : {};
  const serverMessage = typeof result.serverMessage === "string" ? result.serverMessage.trim() : "";

  if (key) {
    const vars = { ...rawParams };
    const siteId = vars.siteId ?? result.siteId;
    if (siteId && !vars.site) vars.site = localizeSiteName(siteId);
    if (key === "res.wrongCredentialsWithReason") {
      if (serverMessage) return t(key, { ...vars, reason: serverMessage });
      return t("res.wrongCredentialsDefault", vars);
    }
    if (serverMessage && ["res.reloginFailed", "res.statusReadFailed", "res.checkinNotConfirmed"].includes(key)) {
      return serverMessage;
    }
    const translated = lookupPath(catalogs[activeLocale], key) ?? lookupPath(zhCN, key);
    if (translated !== undefined) return interpolate(translated, vars);
  }
  return result.message || t("res.unconfirmedResult");
}
