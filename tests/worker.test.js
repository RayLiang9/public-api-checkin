import test from "node:test";
import assert from "node:assert/strict";
import { createWorker } from "../lib/worker.js";
import { SITES, STORAGE_KEY, normalizeState } from "../lib/core.js";

const timestamp = Date.parse("2026-11-09T04:00:00Z"); // 12:00 CST
const onlyAnyRouter = {
  anyrouter: true, omniai: false, xingchi: false, chatflows: false, agentrouter: false, qingxiang: false, keyruo: false
};
const success = {
  status: "success", message: "签到成功", account: { id: "101", username: "local_test" },
  day: "2026-11-09", balanceQuota: 13_000_000, balanceBeforeQuota: 500_000,
  usedBeforeQuota: 0, usedQuota: 0, balanceFresh: true, posted: true
};

function fakeBrowser({ initial = {}, tabs = [], results = [success], hold, activateTemporary = false } = {}) {
  const mergedInitial = {
    ...initial,
    settings: {
      siteEnabled: onlyAnyRouter,
      ...(initial.settings || {})
    }
  };
  const store = { [STORAGE_KEY]: normalizeState(mergedInitial) };
  const tabMap = new Map(tabs.map(tab => [tab.id, { status: "complete", active: false, windowId: 1, ...tab }]));
  const calls = { execute: [], created: [], removed: [], badge: [] };
  let nextTabId = 100;
  const api = {
    storage: { local: {
      get: async key => ({ [key]: structuredClone(store[key]) }),
      set: async value => { Object.assign(store, structuredClone(value)); }
    } },
    tabs: {
      query: async ({ url } = {}) => {
        const prefixes = url ? [url].flat().map(pattern => pattern.replace(/\*$/, "")) : SITES.map(s => s.origin);
        return [...tabMap.values()].filter(tab => prefixes.some(prefix => tab.url?.startsWith(prefix)));
      },
      get: async id => { if (!tabMap.has(id)) throw new Error("Missing tab"); return tabMap.get(id); },
      create: async options => {
        const tab = { ...options, id: nextTabId++, status: "complete", windowId: 1 };
        tabMap.set(tab.id, tab);
        calls.created.push(tab.id);
        return tab;
      },
      remove: async id => { calls.removed.push(id); tabMap.delete(id); },
      update: async (id, options) => { Object.assign(tabMap.get(id), options); }
    },
    windows: { update: async () => {} },
    scripting: { executeScript: async options => {
      calls.execute.push(options);
      if (hold) await hold;
      if (activateTemporary) tabMap.get(options.target.tabId).active = true;
      return [{ frameId: 0, result: typeof results === "function" ? results(options) : (results.shift() ?? success) }];
    } },
    action: {
      setBadgeText: async value => { calls.badge.push(value.text); },
      setBadgeBackgroundColor: async () => {}, setTitle: async () => {}
    },
    runtime: { getURL: path => `chrome-extension://test-extension/${path}` }
  };
  return { api, store, tabMap, calls };
}

test("首次打开没有选中站点，仍可直接手动签到", async () => {
  const mock = fakeBrowser();
  delete mock.store[STORAGE_KEY];
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const state = await worker.snapshot();
  assert.ok(SITES.every(site => state.sites[site.id].enabled === false));
  assert.equal(mock.calls.created.length, 0);
  assert.equal(mock.calls.execute.length, 0);

  const sender = { url: "chrome-extension://test-extension/popup/popup.html" };
  await worker.handleMessage({ type: "OPEN_CONSOLE", siteId: "anyrouter" }, sender);
  assert.equal(mock.calls.created.length, 1);
  assert.equal(mock.tabMap.get(mock.calls.created[0]).active, true);
  const manual = await worker.handleMessage({ type: "CHECK_NOW", siteId: "anyrouter" }, sender);
  assert.equal(manual.lastResult.status, "success");
  assert.equal(manual.sites.anyrouter.enabled, false);
});

test("站点开关及重启仅保存选择，全部签到只处理已选站点", async () => {
  const mock = fakeBrowser({ initial: { settings: { enabled: false, time: "00:10", siteEnabled: onlyAnyRouter } } });
  const options = { now: () => timestamp, sleep: async () => {} };
  const worker = createWorker(mock.api, options);
  const sender = { url: "chrome-extension://test-extension/popup/popup.html" };
  await worker.handleMessage({ type: "SET_SETTINGS", settings: { siteEnabled: { anyrouter: false, omniai: true, xingchi: true } } }, sender);
  const restarted = createWorker(mock.api, options);
  const saved = await restarted.snapshot();
  assert.equal(saved.settings.siteEnabled.omniai, true);
  assert.equal(saved.settings.enabled, undefined);
  assert.equal(mock.calls.created.length, 0);
  assert.equal(mock.calls.execute.length, 0);
  await restarted.handleMessage({ type: "CHECK_NOW", all: true }, sender);
  assert.deepEqual(mock.calls.execute.map(call => call.args[0].site.id), ["omniai", "xingchi"]);
});

test("语言与排序设置不触发签到，独立保存且批量签到沿用自定义顺序", async () => {
  const mock = fakeBrowser();
  const options = { now: () => timestamp, sleep: async () => {} };
  const worker = createWorker(mock.api, options);
  const sender = { url: "chrome-extension://test-extension/popup/popup.html" };
  await worker.handleMessage({ type: "SET_SETTINGS", settings: { locale: "en", siteOrder: ["xingchi", "omniai", "anyrouter"] } }, sender);
  await worker.handleMessage({ type: "SET_SETTINGS", settings: { siteEnabled: { anyrouter: false, omniai: true, xingchi: true } } }, sender);
  const restarted = createWorker(mock.api, options);
  const saved = await restarted.snapshot();
  assert.equal(saved.settings.locale, "en");
  assert.deepEqual(saved.settings.siteOrder.slice(0, 3), ["xingchi", "omniai", "anyrouter"]);
  assert.equal(mock.calls.created.length, 0);
  assert.equal(mock.calls.execute.length, 0);
  await restarted.handleMessage({ type: "CHECK_NOW", all: true }, sender);
  assert.deepEqual(mock.calls.execute.map(call => call.args[0].site.id), ["xingchi", "omniai"]);
  await restarted.changeSettings({ locale: "zh-TW" });
  assert.deepEqual((await restarted.snapshot()).settings.siteOrder, saved.settings.siteOrder);
});

test("手动签到保存结果并关闭自己创建的后台标签页", async () => {
  const mock = fakeBrowser();
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const state = await worker.runCheckin();
  assert.equal(state.completed["101"], "2026-11-09");
  assert.equal(state.running, null);
  assert.equal(state.history.length, 1);
  assert.equal(state.quotaRecords.length, 1);
  assert.equal(state.quotaRecords[0].beforeQuota, 500_000);
  assert.equal(state.quotaRecords[0].afterQuota, 13_000_000);
  assert.deepEqual(mock.calls.removed, mock.calls.created);
  assert.equal(mock.calls.badge.at(-1), "✓");
});

test("全部启用时顺序完成各站手动签到并清理临时后台页，全部成功后显示绿勾", async () => {
  const mock = fakeBrowser({
    initial: {
      settings: {
        siteEnabled: Object.fromEntries(SITES.map(site => [site.id, true]))
      }
    },
    results: options => {
      const site = options.args[0].site;
      if (site.protocol === "keyruo-balance") return { status: "ready", quota: 125_000 };
      if (site.id === "jarvis" && options.args[0].operation === "probe") {
        return { status: "ready", day: "2026-11-09", account: { id: "90" }, balanceQuota: 10_500_000 };
      }
      return {
        status: "success",
        message: "签到成功",
        account: { id: `9${site.resetHour}`, username: `${site.id}_user` },
        day: "2026-11-09",
        balanceBeforeQuota: 500_000,
        balanceQuota: site.id === "jarvis" ? null : 10_500_000,
        posted: true,
        balanceFresh: true
      };
    }
  });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const state = await worker.runCheckin();
  const operations = mock.calls.execute.map(call => call.args[0]);
  assert.deepEqual(operations.filter(item => item.operation === "checkin").map(item => item.site.id), SITES.map(site => site.id));
  assert.deepEqual(operations.filter(item => item.operation === "probe").map(item => item.site.id), ["jarvis"]);
  assert.equal(operations.filter(item => item.site.protocol === "keyruo-balance").length, 1);
  assert.equal(mock.calls.created.length, operations.length);
  assert.deepEqual(mock.calls.removed, mock.calls.created);
  assert.equal(state.sites.keyruo.platformBalance.quota, 125_000);
  assert.equal(state.sites.jarvis.lastResult.balanceQuota, 10_500_000);
  for (const site of SITES) {
    assert.equal(state.sites[site.id].lastResult.status, "success");
  }
  assert.equal(mock.calls.badge.at(-1), "✓");
});

test("贾维斯签到后账号切换、跨日或读取失败时保留回执，不沿用签到前余额", async () => {
  const probe = { status: "ready", account: success.account, day: success.day, balanceQuota: 500_000 };
  for (const after of [{ ...probe, account: { id: "202" } }, { ...probe, day: "2026-11-10" }, { status: "login_required" }]) {
    const mock = fakeBrowser({
      tabs: [{ id: 33, url: "https://jarvisai.to/custom/perks", active: true }],
      results: [probe, { ...success, serverCheckedIn: true, rewardQuota: 7_750_000, balanceQuota: null, balanceFresh: false }, after]
    });
    const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
    await worker.runCheckin({ siteId: "jarvis", operation: "probe" });
    const { sites: { jarvis } } = await worker.runCheckin({ siteId: "jarvis" });
    assert.equal(jarvis.completed["101"], success.day);
    assert.equal(jarvis.account.id, "101");
    assert.equal(jarvis.quotaRecords[0].reportedRewardQuota, 7_750_000);
    assert.equal(jarvis.quotaRecords[0].beforeQuota, 500_000);
    assert.equal(jarvis.quotaRecords[0].afterQuota, null);
    assert.deepEqual(mock.calls.execute.map(call => call.args[0].operation), ["probe", "checkin", "probe"]);
    assert.ok(mock.calls.execute.every(call => call.world === "ISOLATED"));
    assert.deepEqual(mock.calls.removed, mock.calls.created);
    assert.ok(mock.tabMap.has(33));
  }
});

test("贾维斯页面在提交期间关闭或丢失回执时不重复执行", async () => {
  for (const results of [() => { throw new Error("tab closed"); }, () => undefined]) {
    const mock = fakeBrowser({ results });
    const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
    const state = await worker.runCheckin({ siteId: "jarvis" });
    assert.equal(mock.calls.execute.length, 1);
    assert.deepEqual(state.sites.jarvis.completed, {});
    assert.deepEqual(mock.calls.removed, mock.calls.created);
  }
});

test("OpenMinds 跨天后使用新后台页，余额已满时等待手动再次领取", async () => {
  let now = timestamp;
  const account = { id: "302", username: "OpenMinds #302" };
  const mock = fakeBrowser({
    initial: {
      settings: { siteEnabled: { openminds: true } },
      sites: { openminds: { account, completed: { "302": "2026-11-08" } } }
    },
    tabs: [{ id: 33, url: "https://openminds.one/custom/claim", active: true }],
    results: [
      { status: "ready", account, retryable: true, messageKey: "res.balanceFull" },
      { status: "already", account, serverCheckedIn: true, balanceQuota: 500_000 }
    ]
  });
  const worker = createWorker(mock.api, { now: () => now, sleep: async () => {} });
  const first = await worker.runCheckin();
  assert.equal(first.sites.openminds.completed["302"], "2026-11-08");
  assert.equal(mock.calls.execute[0].target.tabId, mock.calls.created[0]);
  assert.equal(mock.calls.execute.length, 1);
  const second = await worker.runCheckin();
  assert.equal(second.sites.openminds.completed["302"], "2026-11-09");
  assert.equal(mock.calls.execute.length, 2);
  assert.deepEqual(mock.calls.removed, mock.calls.created);
  assert.ok(mock.tabMap.has(33));
});

test("Telegram 机器人站点不劫持用户其他聊天标签页，而是创建并回收专用后台标签页", async () => {
  const mock = fakeBrowser({
    initial: {
      settings: {
        enabled: true,
        time: "00:10",
        siteEnabled: { ...onlyAnyRouter, anyrouter: false, keyruo: true }
      }
    },
    tabs: [
      { id: 33, url: "https://web.telegram.org/k/#-1001234567890", active: true }
    ],
    results: options => options.args[0].site.protocol === "keyruo-balance" ? { status: "login_required" } : ({
      status: "success",
      message: "签到成功！+100 积分（连续 1 天）",
      account: { id: "778899", username: "tg_778899" },
      day: "2026-11-09",
      balanceQuota: null,
      rewardQuota: 100 * 500_000,
      serverCheckedIn: true,
      noBalanceFeed: true
    })
  });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const state = await worker.runCheckin({ siteId: "keyruo" });
  assert.equal(mock.calls.execute[0].target.tabId !== 33, true);
  assert.deepEqual(mock.calls.execute.slice(1).map(call => call.args[0].site.origin), ["https://www.keyruo.com", "https://keyruo.com"]);
  assert.equal(state.sites.keyruo.platformBalance.status, "login_required");
  assert.equal(state.sites.keyruo.quotaRecords[0].reportedRewardQuota, 100 * 500_000);
  assert.deepEqual(mock.calls.removed, mock.calls.created);
  assert.equal(mock.tabMap.has(33), true);
  assert.equal(state.sites.keyruo.completed["778899"], "2026-11-09");
  assert.equal(mock.calls.badge.at(-1), "✓");
});

test("KEY RUO 刷新额度始终只访问官网，保留 Telegram 签到状态和历史", async () => {
  const account = { id: "778899", username: "tg_778899" };
  const day = "2026-11-09";
  const mock = fakeBrowser({
    initial: { sites: { keyruo: {
      account, completed: {}, lastResult: { status: "already", account, day }, quotaRecords: []
    } } },
    tabs: [{ id: 7, url: "https://keyruo.com/dashboard" }],
    results: [{ status: "ready", quota: 1_500_000 }, { status: "unavailable" }]
  });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const before = (await worker.snapshot()).sites.keyruo;
  const refresh = async () => (await worker.runCheckin({ siteId: "keyruo", operation: "probe" })).sites.keyruo;
  const first = await refresh();
  assert.equal(first.platformBalance.quota, 1_500_000);
  const second = await refresh();
  assert.equal(second.platformBalance.status, "unavailable");
  assert.deepEqual(second.lastResult, before.lastResult);
  assert.deepEqual(second.quotaRecords, before.quotaRecords);
  assert.equal(mock.calls.execute.length, 2, "官网刷新不应执行 Telegram 页面脚本");
  assert.equal(mock.calls.execute.length, 2);
  for (const call of mock.calls.execute) {
    assert.equal(call.args[0].site.origin, "https://keyruo.com");
    assert.equal(call.world, "ISOLATED");
    assert.equal(call.args[0].completed, undefined);
  }
  assert.equal(mock.calls.created.length, 2);
  assert.equal(first.history.length, before.history.length);
  assert.deepEqual(mock.calls.removed, mock.calls.created);
  assert.ok(mock.tabMap.has(7));
});

test("AgentRouter 凭据仅存独立本地键，snapshot 不泄露密码，且 content script 无法读写凭据", async () => {
  const mock = fakeBrowser({
    initial: { settings: { enabled: false, siteEnabled: { ...onlyAnyRouter, agentrouter: true } } }
  });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const popupSender = { url: "chrome-extension://test-extension/popup/popup.html" };
  await assert.rejects(worker.handleMessage({
    type: "SAVE_CREDENTIALS", siteId: "agentrouter", credentials: { username: "a@b.com", password: "SECRET_PASSWORD" }
  }, { url: "https://agentrouter.org/console", tab: { id: 1 }, frameId: 0 }), /不支持的消息来源/);

  const saved = await worker.handleMessage({
    type: "SAVE_CREDENTIALS", siteId: "agentrouter", credentials: { username: "a@b.com", password: "SECRET_PASSWORD" }
  }, popupSender);
  assert.equal(saved.sites.agentrouter.credentials.configured, true);
  assert.equal(saved.sites.agentrouter.credentials.username, "a@b.com");
  assert.equal(JSON.stringify(saved).includes("SECRET_PASSWORD"), false);

  await worker.handleMessage({ type: "CHECK_NOW", siteId: "agentrouter" }, popupSender);
  assert.equal(mock.calls.execute[0].args[0].credentials.username, "a@b.com");
  assert.equal(mock.calls.execute[0].args[0].credentials.password, "SECRET_PASSWORD");

  const cleared = await worker.handleMessage({ type: "CLEAR_CREDENTIALS", siteId: "agentrouter" }, popupSender);
  assert.equal(cleared.sites.agentrouter.credentials.configured, false);
});

test("复用已有控制台标签页，签到后保留用户标签页", async () => {
  const mock = fakeBrowser({ tabs: [{ id: 1, url: "https://anyrouter.top/profile", active: true }] });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  await worker.runCheckin();
  assert.equal(mock.calls.execute[0].target.tabId, 1);
  assert.equal(mock.calls.created.length, 0);
  assert.equal(mock.calls.removed.length, 0);
});

test("用户主动打开临时标签页时不关闭该标签页", async () => {
  const mock = fakeBrowser({ activateTemporary: true });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  await worker.runCheckin();
  assert.equal(mock.calls.created.length, 1);
  assert.equal(mock.calls.removed.length, 0);
});

test("同时收到全站签到和单站信号时复用进行中的全站任务不重复执行", async () => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const mock = fakeBrowser({ hold });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const first = worker.runCheckin();
  const second = worker.runCheckin({ siteId: "anyrouter" });
  release();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(mock.calls.execute.length, 1);
  assert.deepEqual(one.completed, two.completed);
});

test("服务 worker 重启时回收遗留的后台页并清除运行锁", async () => {
  const mock = fakeBrowser({
    initial: { running: { ownedTabId: 3, startedAt: timestamp - 1000 }, settings: { enabled: false } },
    tabs: [{ id: 3, url: "https://sub.omniai.cc/dashboard", active: false }]
  });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const state = await worker.snapshot();
  assert.equal(state.running, null);
  assert.deepEqual(mock.calls.removed, [3]);
});

test("拒绝网站发送的旧版登录信号和设置请求", async () => {
  const mock = fakeBrowser({ initial: { settings: { enabled: false } } });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  await assert.rejects(worker.handleMessage({ type: "SET_SETTINGS", settings: { enabled: true } }, {
    url: "https://anyrouter.top/profile", tab: { id: 1 }, frameId: 0
  }), /不支持的消息来源/);
  await assert.rejects(worker.handleMessage({ type: "PAGE_READY", userId: "101" }, {
    url: "https://anyrouter.top/profile", tab: { id: 1 }, frameId: 0
  }), /不支持的消息来源/);
  assert.equal(mock.calls.execute.length, 0);
});

test("扩展弹窗在独立标签页预览时同样可读取状态与切换选中站点", async () => {
  const mock = fakeBrowser({ initial: { settings: { enabled: false } } });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const sender = { url: "chrome-extension://test-extension/popup/popup.html", tab: { id: 2 }, frameId: 0 };
  const result = await worker.handleMessage({ type: "SELECT_SITE", siteId: "chatflows" }, sender);
  assert.equal(result.selectedSiteId, "chatflows");
});

test("新标签页暂时 about:blank 时等导航结束再签到", async () => {
  const mock = fakeBrowser();
  const originalGet = mock.api.tabs.get;
  let reads = 0;
  mock.api.tabs.get = async id => {
    reads++;
    return reads === 1 ? { id, url: "about:blank", pendingUrl: "https://anyrouter.top/profile", status: "loading" } : originalGet(id);
  };
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const state = await worker.runCheckin();
  assert.equal(state.lastResult.status, "success");
  assert.equal(mock.calls.execute.length, 1);
});

test("接口成功但额度没有增加时显示问号且不安排复核", async () => {
  const mock = fakeBrowser({ results: [{ ...success, balanceQuota: 500_000 }] });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const state = await worker.runCheckin();
  assert.equal(mock.calls.badge.at(-1), "?");
});

test("手动复核只刷新余额，保留最初签到前基准且不重复 POST", async () => {
  const mock = fakeBrowser({ results: [
    { ...success, balanceQuota: 500_000 },
    { status: "ready", account: success.account, day: success.day, balanceQuota: 13_000_000, usedQuota: 0 }
  ] });
  let now = timestamp;
  const worker = createWorker(mock.api, { now: () => now, sleep: async () => {} });
  await worker.runCheckin();
  await worker.runCheckin({ siteId: "anyrouter", operation: "probe" });
  const state = await worker.snapshot();
  assert.equal(mock.calls.execute[1].args[0].operation, "probe");
  assert.equal(state.quotaRecords[0].beforeQuota, 500_000);
  assert.equal(state.quotaRecords[0].afterQuota, 13_000_000);
  assert.equal(mock.calls.badge.at(-1), "✓");
  assert.equal(state.completed["101"], "2026-11-09");
});

test("手动重新签到可绕过本机完成记录", async () => {
  const mock = fakeBrowser({ initial: { account: success.account, completed: { "101": success.day } } });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  await worker.handleMessage({ type: "CHECK_NOW", siteId: "anyrouter", force: true }, { url: "chrome-extension://test-extension/popup/popup.html" });
  assert.equal(mock.calls.execute[0].args[0].force, true);
});

test("网页端已签到确认时显示绿勾且不安排额度复核，同时优先复用应用标签页", async () => {
  const mock = fakeBrowser({
    tabs: [
      { id: 1, url: "https://anyrouter.top/sign-in", active: false },
      { id: 2, url: "https://anyrouter.top/profile", active: false }
    ],
    results: [{
      status: "already", message: "今日已签到。", account: { id: "101", username: "local_test" },
      day: "2026-11-09", balanceQuota: 50_000_000, balanceBeforeQuota: 50_000_000,
      rewardQuota: 12_500_000, posted: false, serverCheckedIn: true
    }]
  });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const state = await worker.runCheckin();
  assert.equal(mock.calls.execute[0].target.tabId, 2);
  assert.equal(mock.calls.badge.at(-1), "✓");
});
