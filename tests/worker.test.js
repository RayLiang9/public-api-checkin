import test from "node:test";
import assert from "node:assert/strict";
import { createWorker as createRealWorker } from "../lib/worker.js";
import { SITES, STORAGE_KEY, normalizeState } from "../lib/core.js";

const timestamp = Date.parse("2026-11-09T04:00:00Z"); // 12:00 CST
// Existing action tests isolate execution from first-use credential discovery.
const createWorker = (api, dependencies = {}) => createRealWorker(api, { detectCredentials: async () => {}, ...dependencies });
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
  const session = {};
  const tabMap = new Map(tabs.map(tab => [tab.id, { status: "complete", active: false, windowId: 1, ...tab }]));
  const calls = { execute: [], created: [], removed: [], badge: [] };
  let nextTabId = 100;
  const api = {
    storage: { local: {
      get: async key => ({ [key]: structuredClone(store[key]) }),
      remove: async key => { delete store[key]; },
      set: async value => { Object.assign(store, structuredClone(value)); }
    }, session: {
      get: async keys => Object.fromEntries([keys].flat().map(key => [key, structuredClone(session[key])])),
      set: async value => { Object.assign(session, structuredClone(value)); },
      remove: async key => { delete session[key]; }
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

const popupSender = { url: "chrome-extension://test-extension/popup/popup.html" };

test("复制模型密钥仅允许弹窗按站点读取，密钥不进入公开状态", async () => {
  const mock = fakeBrowser();
  const worker = createWorker(mock.api, { fetch: async () => Response.json({ data: [{ id: "test-model" }] }) });
  const getKey = (siteId, sender = popupSender) => worker.handleMessage({ type: "GET_MODEL_API_KEY", siteId }, sender);
  assert.deepEqual(await getKey("anyrouter"), { key: "" });
  await worker.handleMessage({ type: "SAVE_MODEL_API", siteId: "anyrouter",
    config: { endpoint: "https://anyrouter.top/v1", key: "sk-COPY_TEST_SECRET" } }, popupSender);
  assert.deepEqual(await getKey("anyrouter"), { key: "sk-COPY_TEST_SECRET" });
  assert.deepEqual(await getKey("xingchi"), { key: "" });
  assert.doesNotMatch(JSON.stringify(await worker.snapshot()), /sk-COPY_TEST_SECRET/);
  assert.doesNotMatch(JSON.stringify(mock.store[STORAGE_KEY]), /sk-COPY_TEST_SECRET/);
  for (const sender of [{}, { url: "https://anyrouter.top/" }, { url: "chrome-extension://other/popup/popup.html" }]) {
    await assert.rejects(getKey("anyrouter", sender));
  }
  await assert.rejects(getKey("unknown-site"));
  await worker.handleMessage({ type: "CLEAR_MODEL_API", siteId: "anyrouter" }, popupSender);
  assert.deepEqual(await getKey("anyrouter"), { key: "" });
  assert.equal(mock.calls.created.length, 0);
});

test("批量刷新按已选顺序只读查询，保存账号用量，不更改签到完成记录", async () => {
  const mock = fakeBrowser({
    initial: { settings: { siteEnabled: { anyrouter: true, xingchi: true }, siteOrder: ["xingchi", "anyrouter"] } },
    results: options => {
      assert.equal(options.args[0].operation, "probe");
      assert.equal(options.args[0].includeUsage, true);
      return { status: "ready", account: success.account, balanceQuota: 42,
        dailyUsage: { quota: 0, day: "2026-11-09", checkedAt: timestamp, token: "MUST_NOT_LEAK" } };
    }
  });
  const worker = createWorker(mock.api, { now: () => timestamp });
  const state = await worker.handleMessage({ type: "REFRESH_BALANCE", all: true }, popupSender);
  assert.deepEqual(mock.calls.execute.map(call => call.args[0].site.id), ["xingchi", "anyrouter"]);
  assert.deepEqual(state.sites.anyrouter.dailyUsage, { quota: 0, day: "2026-11-09", checkedAt: timestamp, accountId: "101" });
  assert.deepEqual(state.sites.anyrouter.completed, {});
  assert.equal(JSON.stringify(state).includes("MUST_NOT_LEAK"), false);
  assert.equal((await worker.snapshot()).sites.anyrouter.dailyUsage.quota, 0);
});

test("首次使用自动提取令牌并通过 API 签到，之后刷新不再打开网页", async () => {
  const mock = fakeBrowser({ results: () => ({ status: "ready", webBearer: true, account: { id: "42" },
    detectedCredential: { kind: "accessToken", token: "AUTO_FIXTURE" } }) });
  const requests = [];
  const worker = createRealWorker(mock.api, { fetch: async (url, init) => {
    requests.push({ path: new URL(url).pathname, method: init.method });
    assert.equal(init.headers.Authorization, "Bearer AUTO_FIXTURE");
    return Response.json({ code: 0, data: url.includes("/auth/me") ? { id: 42, balance: 5 } : { claimed_today: true } });
  } });
  const checked = await worker.handleMessage({ type: "CHECK_NOW", siteId: "xingchi" }, popupSender);
  assert.equal(checked.sites.xingchi.lastResult.viaToken, true);
  assert.equal(checked.sites.xingchi.lastResult.status, "already");
  assert.equal(mock.calls.execute.length, 1);
  await worker.handleMessage({ type: "REFRESH_BALANCE", siteId: "xingchi" }, popupSender);
  assert.equal(mock.calls.execute.length, 1);
  assert.deepEqual(requests.map(request => request.method), ["GET", "GET", "GET", "GET", "GET"]);
});

test("首次使用无法取得令牌时继续原有网页流程", async () => {
  const mock = fakeBrowser({ results: [{ status: "login_required" }, success] });
  const worker = createRealWorker(mock.api);
  const state = await worker.handleMessage({ type: "CHECK_NOW", siteId: "anyrouter" }, popupSender);
  assert.equal(state.sites.anyrouter.lastResult.status, "success");
  assert.equal(mock.calls.execute[0].args[0].identityOnly, true);
  assert.equal(mock.calls.execute[1].args[0].operation, "checkin");
});

test("账号令牌独立保存，验证、刷新、签到都直连指定站点，不打开页面", async () => {
  const mock = fakeBrowser();
  const calls = [];
  const fetch = async (url, init) => {
    const { pathname, origin } = new URL(url);
    calls.push({ origin, pathname, ...init });
    if (pathname === "/api/user/self") return Response.json({ success: true, data: { id: 42, quota: 100 } });
    if (pathname === "/api/user/checkin") return Response.json({ success: true, data: { stats: { checked_in_today: true } } });
    if (pathname === "/api/v1/auth/me") return Response.json({ code: 0, data: { id: 12, balance: 0 } });
    return Response.json({ code: 0, data: { checked_in: true, claimed_today: true, checked_in_today: true } });
  };
  for (const site of SITES.filter(item => ["checkin", "balance"].includes(item.tokenMode))) {
    calls.length = 0;
    const token = `TEST_TOKEN_${site.id}`;
    const worker = createWorker(mock.api, { fetch });
    const send = type => worker.handleMessage({ type, siteId: site.id }, popupSender);
    const saved = await worker.handleMessage({ type: "SAVE_ACCESS_TOKEN", token: `Bearer ${token}`, siteId: site.id }, popupSender);
    assert.equal(saved.sites[site.id].tokenUserId, site.id === "anyrouter" ? "42" : "12");
    assert.equal(saved.sites[site.id].history.length, 0);
    assert.equal(calls.length, 1);
    const state = await send("REFRESH_BALANCE");
    assert.equal(calls.length, 3);
    if (site.id === "keyruo") {
      assert.equal(state.sites.keyruo.platformBalance.quota, 0);
      assert.deepEqual(state.sites.keyruo.platformBalance.account, { id: "12", username: "" });
      assert.equal(state.sites.keyruo.account, null);
      assert.equal(state.sites.keyruo.history.length, 0);
    } else {
      const checked = await send("CHECK_NOW");
      assert.equal(checked.sites[site.id].lastResult.status, "already");
      assert.equal(calls.length, 5);
    }
    for (const call of calls) {
      assert.equal(call.origin, site.id === "keyruo" ? "https://www.keyruo.com" : site.origin);
      assert.equal(call.headers.Authorization, `Bearer ${token}`);
      assert.equal(call.method, "GET");
      assert.equal(call.credentials, "omit");
      assert.equal(call.redirect, "error");
    }
    assert.doesNotMatch(JSON.stringify([saved, state, mock.store[STORAGE_KEY]]), /TEST_TOKEN/);
  }
  assert.equal(mock.calls.created.length, 0);
  assert.equal(mock.calls.execute.length, 0);
});

test("星驰 API 可以验证十进制字符串余额，签到前后按相同单位核对", async () => {
  const mock = fakeBrowser();
  let balance = "0.00";
  const worker = createWorker(mock.api, { fetch: async (url, init) => {
    if (url.includes("/auth/me")) return Response.json({ code: 0, data: { id: "42", balance } });
    if (init.method === "GET") return Response.json({ code: 0, data: { claimed_today: false } });
    balance = "2.50";
    return Response.json({ code: 0, data: { amount: 2.5 } });
  } });
  const siteId = "xingchi";
  const saved = await worker.handleMessage({ type: "SAVE_ACCESS_TOKEN", siteId, token: "TEST_SECRET" }, popupSender);
  assert.equal(saved.sites.xingchi.tokenUserId, "42");
  assert.equal(saved.sites.xingchi.lastResult.balanceQuota, 0);
  const result = (await worker.runCheckin({ siteId })).sites.xingchi.lastResult;
  assert.equal(result.balanceBeforeQuota, 0);
  assert.equal(result.balanceQuota, 1_250_000);
  assert.equal(result.balanceFresh, true);
});

test("星驰 API 区分访问令牌、登录会话、权限、账号和余额错误，不回显上游敏感文本", async () => {
  const siteId = "xingchi";
  for (const [status, data, pattern] of [
    [401, { code: "INVALID_TOKEN" }, /access_token/],
    [401, { code: "TOKEN_EXPIRED" }, /已过期/],
    [401, { code: 401, reason: "TOKEN_REVOKED" }, /已撤销/],
    [401, { code: "SESSION_BINDING_MISMATCH" }, /验证登录会话/],
    [403, { code: 403, reason: "PANEL_PROOF_KEY_MISMATCH" }, /验证登录会话/],
    [403, { code: 403 }, /权限/],
    [200, { code: 0, data: { balance: 100 } }, /账号信息/],
    [200, { code: 0, data: { id: 42, balance: "" } }, /已识别.*余额/],
    [200, { code: 0, data: { id: 42, balance: null } }, /已识别.*余额/],
    [200, { code: 0, data: { id: 42, balance: "5 USD" } }, /已识别.*余额/]
  ]) {
    const mock = fakeBrowser({ results: [{ status: "login_required", messageKey: "res.loginFirst" }] });
    const calls = [];
    const worker = createWorker(mock.api, { fetch: async (url, init) => {
      calls.push(init.method);
      return Response.json({ ...data, message: "TEST_SECRET" }, { status });
    } });
    await assert.rejects(worker.handleMessage({ type: "SAVE_ACCESS_TOKEN", siteId, token: "TEST_SECRET" }, popupSender), error => {
      assert.match(error.message, pattern);
      assert.match(error.message, new RegExp(`HTTP ${status}`));
      assert.doesNotMatch(error.message, /TEST_SECRET/);
      return true;
    });
    assert.deepEqual(calls, ["GET"]);
    assert.equal((await worker.snapshot()).sites.xingchi.tokenUserId, null);
    assert.equal(mock.calls.execute.length, 1);
  }
});

test("独立探测可自动提取并验证网页 Access Token，独立保存并向弹窗回填", async () => {
  const mock = fakeBrowser({ results: [{ status: "ready", webBearer: true, account: { id: "42" }, balanceQuota: 0 }] });
  const worker = createWorker(mock.api, { now: () => timestamp, fetch: async () => Response.json({ code: 0, data: { id: 42, balance: 1 } }) });
  const send = (type, siteId = "xingchi", token) => worker.handleMessage({ type, siteId, token }, popupSender);
  await assert.rejects(send("DETECT_CREDENTIALS", "invalid"));
  const before = await worker.snapshot();
  const detected = await send("DETECT_CREDENTIALS");
  assert.deepEqual(detected.sites.xingchi.credentialProbe, { accessToken: "missing", website: "bearer", checkedAt: timestamp });
  assert.equal(detected.sites.omniai.credentialProbe, null);
  assert.equal(mock.calls.execute[0].args[0].operation, "probe");
  assert.deepEqual({ ...detected.sites.xingchi, credentialProbe: null }, before.sites.xingchi);
  mock.calls.execute.length = 0;
  mock.calls.execute.push({ args: [{ detectedCredential: { kind: "accessToken", token: "TEST_SECRET" }, account: { id: "42" } }] });
  const extractionWorker = createWorker(mock.api, { now: () => timestamp, fetch: async () => Response.json({ code: 0, data: { id: 42, balance: 1 } }) });
  // Simulate token returned by the page probe through scripting result.
  mock.api.scripting.executeScript = async () => [{ frameId: 0, result: { status: "ready", account: { id: "42" }, webBearer: true, detectedCredential: { kind: "accessToken", token: "TEST_SECRET" } } }];
  const auto = await extractionWorker.handleMessage({ type: "DETECT_CREDENTIALS", siteId: "xingchi" }, popupSender);
  assert.equal(auto.sites.xingchi.tokenUserId, "42");
  assert.equal(auto.detectedCredential.token, "TEST_SECRET");
  assert.doesNotMatch(JSON.stringify(auto.sites), /TEST_SECRET/);
  await send("SAVE_ACCESS_TOKEN", "xingchi", "TEST_SECRET");
  const saved = await send("DETECT_CREDENTIALS");
  assert.equal(saved.sites.xingchi.credentialProbe.accessToken, "valid");
  assert.equal(saved.detectedCredential.token, "TEST_SECRET");
  assert.doesNotMatch(JSON.stringify([await worker.snapshot(), mock.store[STORAGE_KEY]]), /TEST_SECRET/);
  assert.equal((await send("CLEAR_ACCESS_TOKEN")).sites.xingchi.credentialProbe, null);
});

test("所有站点均可独立探测，领取站与重登站只检查登录，KEY RUO 不进入 Telegram", async () => {
  const mock = fakeBrowser({ results: () => ({ status: "ready" }) });
  const worker = createWorker(mock.api);
  await worker.handleMessage({ type: "SAVE_CREDENTIALS", siteId: "agentrouter", credentials: { username: "account", password: "TEST_PASSWORD" } }, popupSender);
  for (const site of SITES) {
    const state = await worker.handleMessage({ type: "DETECT_CREDENTIALS", siteId: site.id }, popupSender);
    const probe = state.sites[site.id].credentialProbe;
    assert.equal(probe.accessToken, site.tokenMode ? "missing" : "unsupported");
    assert.equal(probe.website, site.id === "keyruo" ? "bearer" : "signedIn");
    const [options] = mock.calls.execute.at(-1).args;
    assert.equal(options.identityOnly, true);
    assert.equal(options.site.origin, site.balanceOrigins?.[0] ?? site.origin);
    assert.equal(options.credentials, undefined);
    assert.equal(state.sites[site.id].history.length, 0);
  }
  assert.deepEqual(mock.calls.removed, mock.calls.created);
});

test("令牌与探测结果跨重载保留，回填接口按站隔离且拒绝网页访问，清除后不恢复", async () => {
  const mock = fakeBrowser({ results: () => ({ status: "ready", webBearer: true, account: { id: "42" },
    detectedCredential: { kind: "accessToken", token: "PERSISTED_FIXTURE" } }) });
  const dependencies = { now: () => timestamp, fetch: async () => Response.json({ code: 0, data: { id: 42 } }) };
  const worker = createWorker(mock.api, dependencies);
  await worker.handleMessage({ type: "DETECT_CREDENTIALS", siteId: "jarvis" }, popupSender);
  await mock.api.storage.session.remove("accountToken:jarvis");
  const restarted = createWorker(mock.api, dependencies);
  const state = await restarted.snapshot();
  assert.equal(state.sites.jarvis.tokenUserId, "42");
  assert.equal(state.sites.jarvis.credentialProbe.accessToken, "valid");
  assert.doesNotMatch(JSON.stringify([state, mock.store[STORAGE_KEY]]), /PERSISTED_FIXTURE/);
  const read = siteId => restarted.handleMessage({ type: "GET_ACCESS_TOKEN", siteId }, popupSender);
  assert.equal((await read("jarvis")).token, "PERSISTED_FIXTURE");
  assert.equal((await read("xingchi")).token, "");
  await assert.rejects(restarted.handleMessage({ type: "GET_ACCESS_TOKEN", siteId: "jarvis" }, { url: "https://jarvisai.to/" }));
  await restarted.handleMessage({ type: "CLEAR_ACCESS_TOKEN", siteId: "jarvis" }, popupSender);
  assert.equal((await read("jarvis")).token, "");
});

test("网页令牌验证失败或账号不符时不持久化和回填", async () => {
  for (const response of [{ code: 401 }, { code: 0, data: { id: 43 } }]) {
    const mock = fakeBrowser({ results: () => ({ status: "ready", webBearer: true, account: { id: "42" },
      detectedCredential: { kind: "accessToken", token: "REJECTED_FIXTURE" } }) });
    const worker = createWorker(mock.api, { fetch: async () => Response.json(response) });
    const state = await worker.handleMessage({ type: "DETECT_CREDENTIALS", siteId: "jarvis" }, popupSender);
    assert.equal(state.detectedCredential, undefined);
    assert.equal(state.sites.jarvis.tokenUserId, null);
    assert.equal(mock.store["accountToken:jarvis"], undefined);
  }
});

test("OpenMinds 与贾维斯保存令牌后刷新额度直连 API，失败只回退同账号网页", async () => {
  for (const siteId of ["openminds", "jarvis"]) {
    const mock = fakeBrowser({ results: () => ({ status: "ready", account: { id: "42" }, balanceQuota: 2500000 }) });
    let expired = false;
    const worker = createWorker(mock.api, { fetch: async (url, init) => {
      assert.equal(new URL(url).origin, SITES.find(site => site.id === siteId).origin);
      assert.equal(init.method, "GET");
      assert.equal(init.credentials, "omit");
      return expired ? Response.json({ code: 401 }, { status: 401 }) : Response.json({ code: 0, data: { id: 42, balance: 5 } });
    } });
    await worker.handleMessage({ type: "SAVE_ACCESS_TOKEN", siteId, token: "BALANCE_FIXTURE" }, popupSender);
    const state = await worker.handleMessage({ type: "REFRESH_BALANCE", siteId }, popupSender);
    assert.equal(state.sites[siteId].lastResult.balanceQuota, 2500000);
    assert.equal(state.sites[siteId].lastResult.viaToken, true);
    assert.equal(mock.calls.created.length, 0);
    expired = true;
    const fallback = await worker.handleMessage({ type: "REFRESH_BALANCE", siteId }, popupSender);
    assert.equal(fallback.sites[siteId].lastResult.tokenFallback, true);
    assert.equal(mock.calls.execute.at(-1).args[0].expectedAccountId, "42");
  }
});

test("手填令牌验证失败不覆盖原账号，账号冲突和签到提交后不切换网页", async () => {
  const mock = fakeBrowser();
  const siteId = "omniai";
  const calls = [];
  let id = 42;
  const worker = createWorker(mock.api, { fetch: async (url, init) => {
    calls.push(init.method);
    if (init.method === "POST" || init.headers.Authorization === "Bearer EXPIRED") {
      return Response.json({ message: init.headers.Authorization }, { status: 401 });
    }
    return Response.json({ code: 0, data: url.includes("/status") ? { checked_in: false } : { id, balance: 10 } });
  } });
  const save = (token, siteId = "omniai") => worker.handleMessage({ type: "SAVE_ACCESS_TOKEN", token, siteId }, popupSender);
  await assert.rejects(save("TEST_SECRET", "invalid"));
  await assert.rejects(save("TEST_SECRET", "unknown"));
  await assert.rejects(save("sk-test"));
  await assert.rejects(worker.handleMessage({ type: "SAVE_ACCESS_TOKEN", token: "TEST_SECRET", siteId }, { url: "https://sub.omniai.cc" }));
  assert.equal(calls.length, 0);
  await save("TEST_SECRET");
  await assert.rejects(save("EXPIRED"), /无法验证/);
  id = 43;
  const mismatch = await worker.runCheckin({ siteId });
  assert.equal(mismatch.sites.omniai.lastResult.status, "account_changed");
  assert.deepEqual(calls, ["GET", "GET", "GET"]);
  id = 42;
  const failed = await worker.runCheckin({ siteId });
  assert.equal(failed.sites.omniai.lastResult.messageKey, "res.tokenUnauthorized");
  assert.equal(failed.sites.omniai.lastResult.posted, true);
  assert.deepEqual(calls.slice(3), ["GET", "GET", "POST"]);
  assert.equal(mock.calls.execute.length, 0);
  assert.doesNotMatch(JSON.stringify([mock.store[STORAGE_KEY], failed]), /TEST_SECRET/);
  const cleared = await worker.handleMessage({ type: "CLEAR_ACCESS_TOKEN", siteId }, popupSender);
  assert.equal(cleared.sites.omniai.tokenUserId, null);
  await worker.runCheckin({ siteId, operation: "probe" });
  assert.equal(mock.calls.execute.length, 1);
  assert.equal(mock.calls.execute[0].args[0].site.backgroundPath, "/");
  assert.doesNotMatch(JSON.stringify(mock.calls.execute), /TEST_SECRET/);
});

test("九站网页流程统一保存同账号新令牌，重启后刷新直连正确协议的 API 且不泄露令牌", async () => {
  const scenarios = SITES.flatMap(site => (site.balanceOrigins ? ["probe"] : ["probe", "checkin"])
    .map(operation => ({ site, operation })));
  for (const { site, operation } of scenarios) {
    const siteId = site.id;
    const mock = fakeBrowser({ results: options => {
      assert.equal(options.args[0].extractCredential, true);
      if (!site.balanceOrigins && (operation === "probe" || site.tokenMode === "checkin")) assert.equal(options.args[0].expectedAccountId, "42");
      return { status: operation === "probe" ? "ready" : "already", account: { id: "42" }, balanceQuota: 500000,
        quota: 500000,
        serverCheckedIn: operation === "checkin", detectedCredential: { kind: "accessToken", token: "NEW_WEB_SECRET" } };
    } });
    mock.store[`accountToken:${siteId}`] = { token: "EXPIRED_SECRET", userId: "42" };
    const requests = [];
    const fetch = async (url, init) => {
      requests.push({ url, init });
      if (init.headers.Authorization === "Bearer EXPIRED_SECRET") return Response.json({ code: "TOKEN_EXPIRED" }, { status: 401 });
      assert.equal(init.headers.Authorization, "Bearer NEW_WEB_SECRET");
      const path = new URL(url).pathname;
      assert.ok(["/api/user/self", "/api/log/self/stat", "/api/v1/auth/me", "/api/v1/usage/stats"].includes(path), `${siteId}: ${path}`);
      if (["openminds", "jarvis"].includes(siteId)) assert.ok(path.startsWith("/api/v1/"), `${siteId} must use Sub2API to verify the new token`);
      return Response.json({ success: true, code: 0, data: url.includes("/usage/") ? { total_actual_cost: 0 } : { id: 42, balance: 1, quota: 500000 } });
    };
    let worker = createWorker(mock.api, { now: () => timestamp, fetch });
    const fallback = await worker.runCheckin({ siteId, operation });
    const fallbackResult = site.balanceOrigins ? fallback.sites[siteId].platformBalance : fallback.sites[siteId].lastResult;
    if (operation === "probe" || site.tokenMode === "checkin") assert.equal(fallbackResult.tokenFallback, true);
    assert.equal(mock.store[`accountToken:${siteId}`].token, "NEW_WEB_SECRET", `${siteId}: ${operation}`);
    assert.equal(fallback.sites[siteId].credentialProbe.accessToken, "valid");
    assert.equal(fallback.sites[siteId].tokenUpdatedAt, timestamp);
    assert.doesNotMatch(JSON.stringify([fallback, mock.store[STORAGE_KEY]]), /NEW_WEB_SECRET|EXPIRED_SECRET|detectedCredential/);
    assert.equal(mock.calls.execute.length, 1);
    assert.ok(requests.every(request => request.init.method === "GET"));
    worker = createWorker(mock.api, { now: () => timestamp, fetch });
    const next = await worker.runCheckin({ siteId, operation: "probe" });
    const nextResult = site.balanceOrigins ? next.sites[siteId].platformBalance : next.sites[siteId].lastResult;
    assert.equal(nextResult.viaToken, true);
    assert.equal(mock.calls.execute.length, 1);
  }
});

test("网页新令牌验证失败或账号不一致时保留旧凭据和网页结果", async () => {
  const scenarios = ["xingchi", "jarvis", "openminds"].flatMap(siteId => ["mismatch", "invalid", "network", "websiteMismatch"]
    .map(failure => ({ siteId, failure })));
  for (const { siteId, failure } of scenarios) {
    const mock = fakeBrowser({ results: [{ status: "ready", account: { id: failure === "websiteMismatch" ? "43" : "42" },
      balanceQuota: 123, detectedCredential: { kind: "accessToken", token: "UNVERIFIED_SECRET" } }] });
    mock.store[`accountToken:${siteId}`] = { token: "OLD_SECRET", userId: "42" };
    const worker = createWorker(mock.api, { fetch: async (_url, init) => {
      if (init.headers.Authorization === "Bearer OLD_SECRET" || failure === "invalid") return Response.json({ code: 401 }, { status: 401 });
      if (failure === "network") throw new Error("offline");
      return Response.json({ code: 0, data: { id: 43, balance: 1 } });
    } });
    const state = await worker.runCheckin({ siteId, operation: "probe" });
    assert.equal(mock.store[`accountToken:${siteId}`].token, "OLD_SECRET");
    assert.equal(state.sites[siteId].lastResult.balanceQuota, 123);
    assert.doesNotMatch(JSON.stringify([state, mock.store[STORAGE_KEY]]), /UNVERIFIED_SECRET|OLD_SECRET|detectedCredential/);
  }
});

test("手填令牌 API 失败时回退网页登录；网页登录失败后自动提示令牌入口", async () => {
  const mock = fakeBrowser({ results: [{ status: "ready", account: { id: "42", username: "web-user" }, balanceQuota: 100 }] });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {}, fetch: async () => Response.json({ code: 403, message: "denied" }, { status: 403 }) });
  const siteId = "xingchi";
  await assert.rejects(
    worker.handleMessage({ type: "SAVE_ACCESS_TOKEN", siteId, token: "TEST_SECRET" }, popupSender),
    /已通过网页登录识别账号/,
  );
  let state = await worker.snapshot();
  assert.equal(state.sites.xingchi.tokenUserId, null);
  assert.equal(state.sites.xingchi.lastResult.tokenFallback, true);
  assert.equal(state.sites.xingchi.account.id, "42");
  assert.equal(mock.calls.execute.length, 1);

  const noLogin = fakeBrowser({ results: () => ({ status: "login_required", messageKey: "res.loginFirst" }) });
  let requests = 0;
  const noLoginWorker = createWorker(noLogin.api, { now: () => timestamp, sleep: async () => {}, fetch: async () => {
    requests++;
    return requests === 1
      ? Response.json({ code: 0, data: { id: 42, balance: 10 } })
      : Response.json({ code: 403 }, { status: 403 });
  } });
  await noLoginWorker.handleMessage({ type: "SAVE_ACCESS_TOKEN", siteId, token: "TEST_SECRET" }, popupSender);
  state = await noLoginWorker.runCheckin({ siteId });
  assert.equal(state.sites.xingchi.lastResult.status, "login_required");
  assert.equal(state.sites.xingchi.lastResult.tokenFallback, true);
  assert.equal(noLogin.calls.execute.length, 1);
  assert.equal(noLogin.calls.execute[0].args[0].expectedAccountId, "42");
  assert.doesNotMatch(JSON.stringify([state, noLogin.store[STORAGE_KEY]]), /TEST_SECRET/);
});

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
    assert.deepEqual(mock.calls.execute.map(call => call.world), ["MAIN", "ISOLATED", "ISOLATED"]);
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

test("OpenMinds 领取后通过令牌核对余额，保留实际补额回执", async () => {
  const mock = fakeBrowser({ results: [] });
  let balance = 75.27;
  const worker = createWorker(mock.api, {
    fetch: async () => Response.json({ code: 0, data: { id: 42, balance } })
  });
  const saved = await worker.handleMessage({ type: "SAVE_ACCESS_TOKEN", siteId: "openminds", token: "TOPUP_FIXTURE" }, popupSender);
  mock.api.scripting.executeScript = async () => [{ frameId: 0, result: {
    status: "success", posted: true, serverCheckedIn: true, account: { id: "42" },
    day: saved.sites.openminds.today, balanceBeforeQuota: 37635000,
    balanceQuota: 37635000, rewardQuota: 62365000
  } }];
  balance = 200;
  const state = await worker.runCheckin({ siteId: "openminds" });
  const record = state.sites.openminds.quotaRecords[0];
  assert.equal(record.beforeQuota, 37635000);
  assert.equal(record.afterQuota, 100000000);
  assert.equal(record.reportedRewardQuota, 62365000);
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
  const websiteAccount = { id: "50", username: "website_user" };
  const day = "2026-11-09";
  const mock = fakeBrowser({
    initial: { sites: { keyruo: {
      account, completed: {}, lastResult: { status: "already", account, day }, quotaRecords: []
    } } },
    tabs: [{ id: 7, url: "https://keyruo.com/dashboard" }],
    results: [{ status: "ready", quota: 1_500_000, account: websiteAccount }, { status: "unavailable" }]
  });
  const worker = createWorker(mock.api, { now: () => timestamp, sleep: async () => {} });
  const before = (await worker.snapshot()).sites.keyruo;
  const refresh = async () => (await worker.runCheckin({ siteId: "keyruo", operation: "probe" })).sites.keyruo;
  const first = await refresh();
  assert.equal(first.platformBalance.quota, 1_500_000);
  assert.deepEqual(first.platformBalance.account, websiteAccount);
  assert.deepEqual(first.account, account);
  const reloaded = await createWorker(mock.api, { now: () => timestamp }).snapshot();
  assert.deepEqual(reloaded.sites.keyruo.platformBalance.account, websiteAccount);
  assert.deepEqual(reloaded.sites.keyruo.account, account);
  const second = await refresh();
  assert.equal(second.platformBalance.status, "unavailable");
  assert.equal(second.platformBalance.account, undefined);
  assert.deepEqual(second.account, account);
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

test("同时请求刷新与签到时分别排队，重复刷新复用同一任务", async () => {
  const mock = fakeBrowser({ results: options => options.args[0].operation === "probe"
    ? { ...success, status: "ready", posted: false } : success });
  const worker = createWorker(mock.api, { now: () => timestamp });
  const refresh = worker.runCheckin({ operation: "probe" });
  const duplicate = worker.runCheckin({ operation: "probe" });
  const checkin = worker.runCheckin();
  assert.equal(refresh, duplicate);
  assert.notEqual(refresh, checkin);
  await Promise.all([refresh, duplicate, checkin]);
  assert.deepEqual(mock.calls.execute.map(call => call.args[0].operation), ["probe", "checkin"]);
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
