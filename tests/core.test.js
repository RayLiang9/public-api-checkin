import test from "node:test";
import assert from "node:assert/strict";
import {
  SITES, dayKey, normalizeState, isSiteUrl,
  formatQuota, formatQuotaChange
} from "../lib/core.js";

const time = value => Date.parse(value);
const anyRouterSettings = { siteEnabled: { anyrouter: true } };

test("只有明确开启的站点参与全部签到，缺失或无效的开关默认关闭", () => {
  const state = normalizeState({ settings: { siteEnabled: { anyrouter: true, omniai: "true" } } });
  for (const site of SITES) {
    assert.equal(state.settings.siteEnabled[site.id], site.id === "anyrouter");
  }
});

test("旧版全开配置仅在升级时关闭一次，保留自选站点和签到记录", () => {
  const allEnabled = Object.fromEntries(SITES.map(site => [site.id, true]));
  const legacy = { version: 3, settings: { siteEnabled: allEnabled, time: "10:01" }, completed: { "101": "2026-11-09" } };
  const upgraded = normalizeState(legacy);
  assert.ok(SITES.every(site => upgraded.settings.siteEnabled[site.id] === false));
  assert.equal(upgraded.settings.time, undefined);
  assert.deepEqual(upgraded.completed, legacy.completed);
  upgraded.settings.siteEnabled = allEnabled;
  assert.deepEqual(normalizeState(upgraded).settings.siteEnabled, allEnabled);

  const custom = { ...allEnabled, omniai: false };
  assert.deepEqual(normalizeState({ version: 3, settings: { siteEnabled: custom } }).settings.siteEnabled, custom);
  assert.equal(normalizeState({ version: 3, settings: anyRouterSettings }).settings.siteEnabled.anyrouter, true);
});

test("从站点较少的旧版升级时，旧版默认全开的站点和新增站点都保持关闭", () => {
  const state = normalizeState({
    version: 3,
    sites: { anyrouter: {}, omniai: {} },
    settings: { siteEnabled: { anyrouter: true, omniai: true } }
  });
  assert.ok(SITES.every(site => !state.settings.siteEnabled[site.id]));
});

test("旧版 OpenMinds 账号识别误报保留在历史中，允许当天补签，真实登录提示仍生效", () => {
  const oldError = { status: "login_required", day: "2026-12-02", messageKey: "res.verifyAccountFailed", retryable: false };
  const saved = {
    version: 4,
    settings: { siteEnabled: { openminds: true } },
    sites: { openminds: { lastResult: oldError, history: [oldError] } }
  };
  const state = normalizeState(saved);
  assert.equal(state.sites.openminds.lastResult, null);
  assert.equal(state.sites.openminds.history[0].messageKey, oldError.messageKey);
  saved.sites.openminds.lastResult = { ...oldError, messageKey: "res.openSiteToLogin" };
  assert.equal(normalizeState(saved).sites.openminds.lastResult.status, "login_required");
});

test("签到日期在北京时间午夜切换，和运行电脑时区无关", () => {
  assert.equal(dayKey(time("2026-11-09T15:59:59Z")), "2026-11-09");
  assert.equal(dayKey(time("2026-11-09T16:00:00Z")), "2026-11-10");
});

test("ChatflowsAI 12:00 重置站点的周期在北京时间正午 12:00 切换", () => {
  // 2026-12-06 11:59:59 CST (03:59:59Z) 仍属于 2026-12-05 周期
  assert.equal(dayKey(time("2026-12-06T03:59:59Z"), "chatflows"), "2026-12-05");
  // 2026-12-06 12:00:00 CST (04:00:00Z) 进入 2026-12-06 周期
  assert.equal(dayKey(time("2026-12-06T04:00:00Z"), "chatflows"), "2026-12-06");
});

test("精确匹配已授权的 HTTPS 站点域名", () => {
  assert.equal(isSiteUrl("https://openminds.one/custom/claim", "openminds"), true);
  assert.equal(isSiteUrl("https://openminds.one.example.org/custom/claim"), false);
  assert.equal(isSiteUrl("https://anyrouter.top/profile"), true);
  assert.equal(isSiteUrl("https://sub.omniai.cc/custom/daily-checkin"), true);
  assert.equal(isSiteUrl("https://xingchiapi.com/dashboard"), true);
  assert.equal(isSiteUrl("https://ai.chatflowsai.com/custom/daily-checkin"), true);
  assert.equal(isSiteUrl("https://agentrouter.org/console"), true);
  assert.equal(isSiteUrl("https://gogo.aiqingxiang.xyz/check-in"), true);
  assert.equal(isSiteUrl("https://web.telegram.org/k/#@keyruobot"), true);
  assert.equal(isSiteUrl("https://anyrouter.top.evil.test/console"), false);
  assert.equal(isSiteUrl("http://xingchiapi.com/dashboard"), false);
  assert.equal(isSiteUrl("http://gogo.aiqingxiang.xyz/check-in"), false);
});

test("额度格式化支持美元、人民币和积分", () => {
  assert.equal(formatQuota(50_000_000, "USD"), "$100.00");
  assert.equal(formatQuota(50_000_000, "CNY"), "¥100.00");
  assert.equal(formatQuotaChange(50_000_000, "CNY"), "+¥100.00");
  assert.equal(formatQuotaChange(-25_000_000, "CNY"), "−¥50.00");
  assert.equal(formatQuota(0, "POINTS"), "0 积分");
  assert.equal(formatQuotaChange(150_000_000, "POINTS"), "+300 积分");
  assert.equal(formatQuota(625_000_000, "POINTS"), "1,250 积分");
});

test("旧版单站存储升级时无损迁移到 sites.anyrouter 并初始化其余站点", () => {
  const state = normalizeState({
    settings: { enabled: true, time: "10:01" },
    account: { id: "101", username: "demo_user" },
    completed: { "101": "2026-12-05" }
  });
  assert.equal(state.sites.anyrouter.account.id, "101");
  assert.equal(state.sites.anyrouter.completed["101"], "2026-12-05");
  assert.equal(state.sites.omniai.account, null);
  assert.equal(state.sites.xingchi.account, null);
  assert.equal(state.sites.chatflows.account, null);
  assert.equal(state.sites.qingxiang.account, null);
  assert.equal(state.sites.keyruo.account, null);
  assert.equal(state.settings.time, undefined);
});
