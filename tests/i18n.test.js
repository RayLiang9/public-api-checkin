import test from "node:test";
import assert from "node:assert/strict";
import { formatResultMessage, setLocale, t, localizeSiteName } from "../lib/i18n.js";
import { normalizeState, normalizeSettings, DEFAULT_SITE_ORDER } from "../lib/core.js";

test("不支持的语言回退为简体中文，清理定时设置并保留站点选择与签到记录", () => {
  const state = normalizeState({
    settings: { locale: "de", time: "00:10", enabled: true, siteEnabled: { keyruo: true } },
    sites: { keyruo: { completed: { "101": "2026-12-14" }, retry: { attempt: 1 } } }
  });
  assert.deepEqual(Object.keys(state.settings), ["siteEnabled", "siteOrder", "locale"]);
  assert.equal(state.settings.locale, "zh-CN");
  assert.deepEqual(state.settings.siteOrder, DEFAULT_SITE_ORDER);
  assert.equal(state.settings.siteEnabled.keyruo, true);
  assert.equal(state.sites.keyruo.completed["101"], "2026-12-14");
  assert.equal(state.sites.keyruo.retry, undefined);
});

test("语言、站点排序与选择均被保留，无效站点和重复排序项会被清理", () => {
  const settings = normalizeSettings({ locale: "zh-TW", siteOrder: ["openminds", "keyruo", "openminds", "invalid", null], siteEnabled: { keyruo: true } });
  assert.equal(settings.locale, "zh-TW");
  assert.deepEqual(settings.siteOrder, ["openminds", "keyruo", ...DEFAULT_SITE_ORDER.filter(id => !["openminds", "keyruo"].includes(id))]);
  assert.equal(settings.siteEnabled.keyruo, true);
  assert.deepEqual(normalizeSettings(settings), settings);
  assert.equal(normalizeSettings({ locale: "en" }).locale, "en");
});

test("三种语言支持即时切换，历史消息键也会按所选语言显示", () => {
  try {
    setLocale("zh-TW");
    assert.equal(t("ui.checkAll"), "全部簽到");
    assert.equal(localizeSiteName("xingchi"), "星馳API");
    assert.equal(formatResultMessage({ messageKey: "res.checkinSuccess" }), "簽到成功。");
    setLocale("en");
    assert.equal(t("ui.checkAll"), "Check all");
    assert.equal(t("ui.moveSiteUp", { site: "OpenMinds" }), "Move OpenMinds up");
    assert.equal(formatResultMessage({ messageKey: "res.checkinSuccess" }), "Check-in succeeded.");
    assert.equal(formatResultMessage({ message: "服务器原文" }), "服务器原文");
    assert.equal(setLocale("invalid"), "zh-CN");
    assert.equal(t("ui.checkAll"), "全部签到");
  } finally { setLocale("zh-CN"); }
});

test("带消息键的旧记录使用中文展示，无消息键时保留原文", () => {
  const result = { siteId: "xingchi", messageKey: "res.sessionExpired", message: "Session expired" };
  assert.equal(formatResultMessage(result), "星驰API 登录已失效，请重新登录后补签。");
  assert.equal(formatResultMessage({ message: "旧记录" }), "旧记录");
  assert.match(formatResultMessage({
    messageKey: "res.wrongCredentialsWithReason", siteId: "agentrouter", serverMessage: "密码错误"
  }), /密码错误.*AgentRouter/);
});
