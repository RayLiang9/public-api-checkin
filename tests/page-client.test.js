import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { checkinInPage } from "../lib/page-client.js";
import { getSite } from "../lib/sites.js";

const timestamp = Date.parse("2026-12-02T04:00:00Z");
class TestDate extends Date {
  constructor(...arguments_) { super(...(arguments_.length ? arguments_ : [timestamp])); }
  static now() { return timestamp; }
}

const authBundle = (id = 101) => ({
  success: true,
  data: {
    access_token: "BEARER_SECRET_TOKEN_DO_NOT_LEAK",
    token_type: "Bearer",
    access_expires_at: Math.floor(timestamp / 1000) + 900,
    user: { id, username: `test_${id}`, role: 1 },
    session: { sid: "sid_secret_1", current: true }
  }
});

const self = (id = 101, quota = 500_000, used = 0) => ({
  success: true,
  data: { id, username: `test_${id}`, quota, used_quota: used, access_token: "TEST_SECRET_MUST_NOT_ESCAPE" }
});

const checkinStatus = ({ checkedInToday = false, records = [], enabled = true } = {}) => ({
  success: true,
  data: {
    enabled,
    stats: {
      checked_in_today: checkedInToday,
      total_checkins: records.length,
      records
    }
  }
});

test("今日消耗使用北京时间当天统计，保留零值，不把累计或标准计费当实际扣费", async () => {
  for (const cost of [0, "1.25", null, -1]) {
    const site = getSite("chatflows");
    const { result, requests } = await simulate([
      { body: { code: 0, data: { id: 42, balance: 10, used_quota: 999999 } } },
      { body: { code: 0, data: { total_actual_cost: cost, total_cost: 999 } } }
    ], { site, operation: "probe", includeUsage: true }, {
      location: { origin: site.origin },
      localStorage: { getItem: key => key === "auth_token" ? "PRIVATE_TOKEN" : null }
    });
    assert.equal(result.status, "ready");
    assert.equal(result.dailyUsage.day, "2026-12-02");
    assert.equal(result.dailyUsage.quota, cost === 0 ? 0 : cost === "1.25" ? 625000 : null);
    assert.match(requests[1].url, /start_date=2026-12-02&end_date=2026-12-02&timezone=Asia%2FShanghai/);
    assert.ok(requests.every(request => request.init.method === "GET"));
    assert.equal(JSON.stringify(result).includes("PRIVATE_TOKEN"), false);
  }
});

test("New API 今日消耗只汇总 type=2 当天日志，统计失败不影响余额", async () => {
  for (const stats of [{ success: true, data: { quota: 125000 } }, { success: true, data: { quota: 0 } }, { success: false }]) {
    const { result, requests } = await simulate([
      { body: authBundle() }, { body: self() }, { body: stats }
    ], { operation: "probe", includeUsage: true });
    assert.equal(result.status, "ready");
    assert.equal(result.balanceQuota, 500000);
    assert.equal(result.dailyUsage.quota, stats.success ? stats.data.quota : null);
    assert.match(requests[2].url, /\/api\/log\/self\/stat\?type=2&start_timestamp=1796140800&end_timestamp=1796184000/);
    assert.ok(requests.every(request => !request.url.includes("checkin")));
  }
});

async function simulate(responses, options = {}, overrides = {}) {
  const requests = [];
  const context = {
    Date: TestDate, setTimeout, clearTimeout, AbortController, AbortSignal,
    navigator: { locks: { request: (_name, _opts, fn) => fn() } },
    location: { origin: "https://anyrouter.top" },
    document: {
      cookie: "new_api_has_session=1",
      body: { innerText: "Any Router" },
      querySelector: () => ({}),
      documentElement: { innerHTML: "<div id='root'>Any Router</div>" }
    },
    localStorage: { getItem: key => key === "user" ? JSON.stringify({ id: 999, access_token: "STALE_LEGACY_SECRET" }) : null },
    fetch: async (url, init) => {
      requests.push({ url, init });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      if (!next) throw new Error(`Unexpected request: ${init?.method || "GET"} ${url}`);
      const status = next.status ?? 200;
      return {
        status, ok: status >= 200 && status < 300,
        headers: { get: key => key === "Date" ? new Date(timestamp).toUTCString() : null },
        text: async () => typeof next.body === "string" ? next.body : JSON.stringify(next.body)
      };
    },
    ...overrides
  };
  const result = await vm.runInNewContext(`(${checkinInPage.toString()})(${JSON.stringify(options)})`, context);
  return { result: JSON.parse(JSON.stringify(result)), requests };
}

async function jarvis({ userId = 42, src = "/perks/?user_id=42", claimed = false, receipt,
  balance = "$10.25", operation = "checkin", error = "", label = "签到领取 $340" } = {}) {
  const site = getSite("jarvis");
  let clicks = 0;
  const message = { textContent: "" };
  const button = {
    disabled: claimed, textContent: claimed ? "今天已签到" : label,
    click() { clicks++; message.textContent = receipt || ""; }
  };
  const elements = {
    "button#cib": button, "#ciamt": { textContent: "$340" }, "#cim": message, "#hello .err": { textContent: error }
  };
  const frame = { src: new URL(src, site.origin).href, contentDocument: {
    location: { origin: site.origin, pathname: "/perks/", search: "" },
    querySelector: selector => elements[selector]
  } };
  const { result, requests } = await simulate([], { site, operation }, {
    URL, URLSearchParams, location: { origin: site.origin, pathname: "/custom/perks" }, setTimeout: fn => fn(),
    localStorage: { getItem: key => key === "auth_user" ? JSON.stringify({ id: userId }) : null },
    document: {
      body: { innerText: "福利" }, querySelector: selector => selector === "iframe.custom-embed-frame" ? frame : null,
      querySelectorAll: () => [{ textContent: "Available balance", nextElementSibling: { textContent: balance } }]
    }
  });
  assert.equal(clicks, receipt === undefined ? 0 : 1);
  assert.equal(requests.length, 0);
  return result;
}

test("贾维斯已签到不拿展示金额当奖励，刷新只读且区分零余额和未知余额", async () => {
  const result = await jarvis({ claimed: true });
  assert.equal(result.status, "already");
  assert.equal(result.serverCheckedIn, true);
  assert.equal(result.rewardQuota, undefined);
  assert.equal(result.balanceQuota, 5_125_000);
  assert.equal((await jarvis({ operation: "probe", balance: "$0.00" })).balanceQuota, 0);
  assert.equal((await jarvis({ operation: "probe", balance: "—" })).status, "interface_changed");
});

test("贾维斯账号冲突、演示模式、登录过期和按钮变更时不点击", async () => {
  assert.equal((await jarvis({ userId: 43 })).status, "account_changed");
  assert.equal((await jarvis({ src: "/perks/?demo=1" })).status, "disabled");
  assert.equal((await jarvis({ error: "请先登录" })).status, "login_required");
  assert.equal((await jarvis({ label: "领取补给" })).status, "interface_changed");
});

test("贾维斯达到上限只计连签，缺少回执不能认定成功", async () => {
  const capped = await jarvis({ receipt: "签到攒下的额度已到 $2000 上限（邀请、补给箱等其他奖励不算在内），今天签到不加额度，连签照算（连续第 3 天）。" });
  assert.equal(capped.status, "success");
  assert.equal(capped.serverCheckedIn, true);
  assert.equal(capped.rewardQuota, 0);
  assert.equal((await jarvis({ receipt: "" })).status, "failure");
  assert.equal((await jarvis({ receipt: "请先登录" })).status, "login_required");
});

async function openMinds(status, label, {
  operation = "checkin", message = "", pathname = "/custom/claim", search = "?user_id=42", src = `/claim/${search}`, userId,
  profile, token, apiProfile
} = {}) {
  const site = getSite("openminds");
  const button = { textContent: label, disabled: label !== "领取", click: () => assert.fail("unexpected click") };
  const elements = {
    "button#b1": button, "#b1": button, "#avail": { textContent: status }, "#m1": { textContent: message },
    "#bal .lg .c-d + b": { textContent: "$30.00" }, "#bal .lg .c-p + b": { textContent: "$1.25" }
  };
  const frame = { src: new URL(src, site.origin).href, contentDocument: {
    location: { origin: site.origin, pathname: "/claim/", search },
    querySelector: selector => elements[selector]
  } };
  const { result, requests } = await simulate(token ? [{ body: { code: 0, data: apiProfile } }] : [], { site, operation }, {
    URL, URLSearchParams, location: { origin: site.origin, pathname },
    localStorage: { getItem: key => key === "auth_user" ? JSON.stringify(profile ?? (userId ? { id: userId } : null))
      : key === "auth_token" ? token : null },
    document: { body: { innerText: "每日领取" }, querySelector: () => frame }
  });
  assert.equal(requests.length, token ? 1 : 0);
  if (token) {
    assert.equal(requests[0].init.method, "GET");
    assert.equal(requests[0].url, `${site.origin}/api/v1/auth/me`);
    assert.equal(JSON.stringify(result).includes(token), false);
  }
  return result;
}

test("OpenMinds 领取页显示同账号官网资料中的用户名或完整邮箱", async () => {
  for (const [profile, expected] of [
    [{ id: 42, username: "alice" }, "alice"],
    [{ id: 42, username: "", email: "alice@example.com" }, "alice@example.com"],
    [{ id: 42, username: "  ", nickname: "Alice" }, "Alice"]
  ]) {
    const result = await openMinds("可领 $1.00", "领取", { operation: "probe", profile });
    assert.equal(result.account.username, expected);
    assert.equal(result.account.id, "42");
  }
  const result = await openMinds("可领 $1.00", "领取", {
    operation: "probe", token: "PRIVATE_PROFILE_TOKEN", profile: { id: 42, username: "old_name" },
    apiProfile: { id: 42, username: "", email: "current@example.com", access_token: "UNRELATED_SECRET" }
  });
  assert.equal(result.account.username, "current@example.com");
  assert.equal(JSON.stringify(result).includes("UNRELATED_SECRET"), false);
  const conflict = await openMinds("可领 $1.00", "领取", {
    token: "PRIVATE_PROFILE_TOKEN", apiProfile: { id: 43, username: "another_account" }
  });
  assert.equal(conflict.status, "account_changed");
  assert.equal(conflict.account, undefined);
  const unavailable = await openMinds("可领 $1.00", "领取", {
    operation: "probe", token: "PRIVATE_PROFILE_TOKEN", profile: { id: 42, username: "alice" }
  });
  assert.equal(unavailable.status, "ready");
  assert.equal(unavailable.account.username, "alice");
});

test("OpenMinds 令牌刷新账号使用完整邮箱", async () => {
  const site = { ...getSite("openminds"), protocol: "sub2api-user-checkin" };
  const { result } = await simulate([
    { body: { code: 0, data: { id: 42, username: "", email: "alice@example.com", balance: 5 } } }
  ], { site, operation: "probe", identityOnly: true }, {
    location: { origin: site.origin },
    localStorage: { getItem: key => key === "auth_token" ? "PRIVATE_TOKEN" : null }
  });
  assert.deepEqual(result.account, { id: "42", username: "alice@example.com" });
});

test("OpenMinds 已领只记录实际补入额度，不将目标额度当作奖励", async () => {
  const result = await openMinds("今日额度已补满 $200昨天剩 $75.27，今天补了 $124.73", "明天再来");
  assert.equal(result.status, "already");
  assert.equal(result.account.id, "42");
  assert.equal(result.serverCheckedIn, true);
  assert.equal(result.rewardQuota, 62_365_000);
  assert.equal(result.balanceQuota, 15_625_000);
});

test("OpenMinds 清空领取页地址参数后，仍能从原始嵌入地址识别已签到的账号", async () => {
  const result = await openMinds("今日额度已补满 $200", "明天再来", {
    operation: "probe", search: "", src: "/claim/?theme=light&user_id=302&extra=UNRELATED_VALUE"
  });
  assert.equal(result.status, "already");
  assert.equal(result.account.id, "302");
  assert.equal(result.balanceQuota, 15_625_000);
  assert.equal(JSON.stringify(result).includes("UNRELATED_VALUE"), false);
});

test("OpenMinds 领取页就绪后可用站点账号 ID，缺少或冲突时不领取、不误报登录失效", async () => {
  const ready = await openMinds("可领 $1.00", "领取", { operation: "probe", search: "", userId: 302 });
  assert.equal(ready.status, "ready");
  assert.equal(ready.account.id, "302");
  assert.equal((await openMinds("—", "领取", { search: "" })).status, "page_loading");
  const unknown = await openMinds("可领 $1.00", "领取", { search: "" });
  assert.equal(unknown.status, "interface_changed");
  assert.equal(unknown.retryable, true);
  const conflict = await openMinds("可领 $1.00", "领取", { search: "", src: "/claim/?user_id=42", userId: 302 });
  assert.equal(conflict.status, "account_changed");
  assert.equal(conflict.account, undefined);
});

test("OpenMinds 余额已满仍可稍后领取，暂停、未知状态和只读刷新均不点击", async () => {
  const full = await openMinds("余额已满", "用掉一些再来领");
  assert.equal(full.status, "ready");
  assert.equal(full.retryable, true);
  assert.equal((await openMinds("暂停中", "领取")).status, "disabled");
  assert.equal((await openMinds("未知", "领取")).status, "interface_changed");
  assert.equal((await openMinds("可领 $0.00", "领取")).status, "interface_changed");
  assert.equal((await openMinds("可领 $1.00", "领取", { operation: "probe" })).status, "ready");
});

test("OpenMinds 登录跳转和领取页登录过期均提示登录", async () => {
  assert.equal((await openMinds("", "", { pathname: "/login" })).status, "login_required");
  assert.equal((await openMinds("—", "领取", { search: "", userId: 302, message: "登录已过期，请刷新页面或重新登录" })).status, "login_required");
});

test("新版 Bearer 认证后查询签到状态并调用 /api/user/checkin，不把令牌带回插件", async () => {
  const { result, requests } = await simulate([
    { body: authBundle(101) },
    { body: self(101, 500_000) },
    { body: checkinStatus({ checkedInToday: false }) },
    { body: { success: true, message: "签到成功", data: { checkin_date: "2026-12-02", quota_awarded: 12_500_000 } } },
    { body: self(101, 13_000_000) }
  ]);
  assert.equal(result.status, "success");
  assert.equal(result.account.id, "101");
  assert.equal(result.balanceBeforeQuota, 500_000);
  assert.equal(result.balanceQuota, 13_000_000);
  assert.equal(result.rewardQuota, 12_500_000);
  assert.equal(result.balanceFresh, true);
  assert.equal(result.posted, true);
  assert.equal(result.serverCheckedIn, true);
  assert.equal(requests[0].url, "https://anyrouter.top/api/user/auth/refresh");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[1].init.headers.Authorization, "Bearer BEARER_SECRET_TOKEN_DO_NOT_LEAK");
  assert.equal(requests[2].url, "https://anyrouter.top/api/user/checkin?month=2026-12");
  assert.equal(requests[3].url, "https://anyrouter.top/api/user/checkin");
  assert.equal(requests[3].init.method, "POST");
  assert.equal(JSON.stringify(result).includes("SECRET"), false);
});

test("网页端当天已签到时通过 GET /api/user/checkin 直接确认并读取奖励，不重复发 POST", async () => {
  const { result, requests } = await simulate([
    { body: authBundle(101) },
    { body: self(101, 50_000_000) },
    { body: checkinStatus({
      checkedInToday: true,
      records: [{ checkin_date: "2026-12-02", quota_awarded: 12_500_000 }]
    }) }
  ]);
  assert.equal(result.status, "already");
  assert.equal(result.serverCheckedIn, true);
  assert.equal(result.posted, undefined);
  assert.equal(result.rewardQuota, 12_500_000);
  assert.equal(requests.length, 3);
});

test("认证刷新遇到 409 AUTH_REFRESH_RACE 时短暂等待后自动重试成功", async () => {
  const { result, requests } = await simulate([
    { status: 409, body: { success: false, code: "AUTH_REFRESH_RACE", message: "Refresh race" } },
    { body: authBundle(101) },
    { body: self(101, 500_000) },
    { body: checkinStatus({ checkedInToday: true, records: [{ checkin_date: "2026-12-02", quota_awarded: 12_500_000 }] }) }
  ], {}, { setTimeout: callback => { queueMicrotask(callback); return 1; }, clearTimeout: () => {} });
  assert.equal(result.status, "already");
  assert.equal(requests[0].url, "https://anyrouter.top/api/user/auth/refresh");
  assert.equal(requests[1].url, "https://anyrouter.top/api/user/auth/refresh");
});

test("新版认证 401 时忽略残留的旧版 localStorage.user，不误判账号或继续请求签到", async () => {
  const { result, requests } = await simulate([
    { status: 401, body: { success: false, message: "Unauthorized" } }
  ]);
  assert.equal(result.status, "login_required");
  assert.equal(result.attemptedUserId, null);
  assert.equal(requests.length, 1);
});

test("旧版站点返回 404 时兼容回退 New-Api-User 与 /api/user/sign_in", async () => {
  const { result, requests } = await simulate([
    { status: 404, body: { success: false, message: "Not Found" } },
    { body: self(101, 500_000) },
    { status: 404, body: { success: false, message: "Not Found" } },
    { status: 404, body: { success: false, message: "Not Found" } },
    { body: { success: true, message: "签到成功" } },
    { body: self(101, 13_000_000) }
  ], {}, {
    localStorage: { getItem: key => key === "user" ? JSON.stringify({ id: 101 }) : null }
  });
  assert.equal(result.status, "success");
  assert.equal(requests[1].init.headers["New-Api-User"], "101");
  assert.equal(requests[4].url, "https://anyrouter.top/api/user/sign_in");
});

test("当天已确认的账号仍核对真实会话但不请求签到接口", async () => {
  const { result, requests } = await simulate([
    { body: authBundle(101) },
    { body: self(101) }
  ], { completed: { "101": "2026-12-02" } });
  assert.equal(result.status, "already");
  assert.equal(result.cached, true);
  assert.equal(requests.length, 2);
});

test("网站 false 加今日已签到是已完成，Turnstile 验证提示返回 verification_required", async () => {
  const already = await simulate([
    { body: authBundle(101) },
    { body: self(101) },
    { body: checkinStatus({ checkedInToday: false }) },
    { body: { success: false, message: "今日已签到" } },
    { body: self(101) }
  ]);
  assert.equal(already.result.status, "already");

  const turnstile = await simulate([
    { body: authBundle(101) },
    { body: self(101) },
    { body: checkinStatus({ checkedInToday: false }) },
    { body: { success: false, message: "Turnstile verification failed" } }
  ]);
  assert.equal(turnstile.result.status, "verification_required");
  assert.equal(turnstile.result.retryable, true);

  const failure = await simulate([
    { body: authBundle(101) },
    { body: self(101) },
    { body: checkinStatus({ checkedInToday: false }) },
    { body: { success: false, message: "签到失败，请稍后重试" } }
  ]);
  assert.equal(failure.result.status, "failure");
});

test("返回空对象或字符串 success 的网页不会伪造签到成功", async () => {
  const ambiguous = await simulate([
    { body: authBundle(101) }, { body: self(101) }, { body: checkinStatus({ checkedInToday: false }) }, { body: {} }
  ]);
  assert.equal(ambiguous.result.status, "failure");
  const html = await simulate([
    { body: authBundle(101) }, { body: self(101) }, { body: checkinStatus({ checkedInToday: false }) }, { body: "<html>success</html>" }
  ]);
  assert.equal(html.result.status, "interface_changed");
});

test("防护 HTML 被识别为需要网页验证，不执行页面返回的脚本", async () => {
  const { result } = await simulate([
    { body: "<html><script>var arg1='123';document.cookie='acw_sc__v2=123'</script></html>" }
  ]);
  assert.equal(result.status, "verification_required");
  assert.equal(result.retryable, true);
});

test("限流和服务端错误等待重试", async () => {
  for (const status of [429, 503]) {
    const { result } = await simulate([{ status, body: { success: false, message: "Temporarily unavailable" } }]);
    assert.equal(result.status, "server_error");
    assert.equal(result.retryable, true);
  }
});

test("网站用 HTML 返回限流或网关错误时仍可重试", async () => {
  for (const status of [429, 502]) {
    const { result } = await simulate([{ status, body: "<html>Temporarily unavailable</html>" }]);
    assert.equal(result.status, "server_error");
    assert.equal(result.retryable, true);
  }
});

test("认证令牌与 /api/user/self 账号不一致则中止签到，避免串账号", async () => {
  const { result, requests } = await simulate([
    { body: authBundle(101) },
    { body: self(102) }
  ]);
  assert.equal(result.status, "account_changed");
  assert.equal(requests.length, 2);
});

test("已成功的 POST 不受随后余额接口断网影响", async () => {
  const { result } = await simulate([
    { body: authBundle(101) },
    { body: self(101) },
    { body: checkinStatus({ checkedInToday: false }) },
    { body: { success: true, message: "签到成功", data: { quota_awarded: 12_500_000 } } },
    new Error("offline")
  ]);
  assert.equal(result.status, "success");
  assert.equal(result.balanceFresh, false);
});

test("网站关闭签到不计入已完成记录", async () => {
  const { result } = await simulate([
    { body: authBundle(101) },
    { body: self(101) },
    { body: checkinStatus({ enabled: false }) }
  ]);
  assert.equal(result.status, "disabled");
});

test("序列化函数运行在错误域名时拒绝发请求", async () => {
  const { result, requests } = await simulate([], {}, { location: { origin: "https://unrelated.test" } });
  assert.equal(result.status, "interface_changed");
  assert.equal(requests.length, 0);
});

test("只读刷新不调用签到接口，即使本机已经记录完成", async () => {
  const { result, requests } = await simulate([
    { body: authBundle(101) },
    { body: self(101) }
  ], { operation: "probe", completed: { "101": "2026-12-02" } });
  assert.equal(result.status, "ready");
  assert.equal(requests.length, 2);
  assert.equal(result.posted, undefined);
});

test("额度延迟显示时有限复查直到观察到增加", async () => {
  const { result, requests } = await simulate([
    { body: authBundle(101) },
    { body: self(101, 500_000) },
    { body: checkinStatus({ checkedInToday: false }) },
    { body: { success: true, data: { quota_awarded: 12_500_000 } } },
    { body: self(101, 500_000) },
    { body: self(101, 13_000_000) }
  ], {}, { setTimeout: callback => { queueMicrotask(callback); return 1; }, clearTimeout: () => {} });
  assert.equal(result.balanceQuota, 13_000_000);
  assert.equal(result.balanceBeforeQuota, 500_000);
  assert.equal(requests.length, 6);
});

test("OmniAi (sub2api-custom-checkin) 读取余额并完成每日签到，美元金额统一换算且不泄露令牌", async () => {
  const store = new Map([
    ["auth_token", "OMNI_ACCESS_SECRET"],
    ["refresh_token", "OMNI_REFRESH_SECRET"],
    ["auth_user", JSON.stringify({ id: 105, email: "demo_user@example.com" })]
  ]);
  const { result, requests } = await simulate([
    { body: { code: 0, message: "success", data: { id: 105, email: "demo_user@example.com", username: "", balance: 1000.5 } } },
    { body: { code: 0, message: "success", data: { enabled: true, checked_in: false, can_checkin: true, amount: 288, period_key: "2026-12-02" } } },
    { body: { code: 0, message: "success", data: { amount: 288 } } },
    { body: { code: 0, message: "success", data: { id: 105, email: "demo_user@example.com", username: "", balance: 1288.5 } } }
  ], {
    site: { id: "omniai", name: "OmniAi", origin: "https://sub.omniai.cc", protocol: "sub2api-custom-checkin", resetHour: 0 }
  }, {
    location: { origin: "https://sub.omniai.cc" },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, val) => store.set(key, val) }
  });
  assert.equal(result.status, "success");
  assert.equal(result.account.id, "105");
  assert.equal(result.account.username, "demo_user");
  assert.equal(result.balanceBeforeQuota, Math.round(1000.5 * 500_000));
  assert.equal(result.balanceQuota, Math.round(1288.5 * 500_000));
  assert.equal(result.rewardQuota, 288 * 500_000);
  assert.equal(requests[1].url, "https://sub.omniai.cc/api/checkin/status");
  assert.equal(requests[2].url, "https://sub.omniai.cc/api/checkin");
  assert.equal(JSON.stringify(result).includes("SECRET"), false);
});

test("星驰API (sub2api-user-checkin) 支持 access_token 过期自动 refresh 并调用 /api/v1/user/checkin", async () => {
  const store = new Map([
    ["auth_token", "EXPIRED_XINGCHI_SECRET"],
    ["refresh_token", "VALID_XINGCHI_REFRESH_SECRET"],
    ["token_expires_at", String(timestamp - 5_000)],
    ["auth_user", JSON.stringify({ id: 106, username: "demo_xingchi" })]
  ]);
  const { result, requests } = await simulate([
    { body: { code: 0, message: "success", data: { access_token: "NEW_XINGCHI_SECRET", refresh_token: "ROTATED_REFRESH_SECRET", expires_in: 7200 } } },
    { body: { code: 0, message: "success", data: { id: 106, username: "demo_xingchi", balance: 2000.25 } } },
    { body: { code: 0, message: "success", data: { enabled: true, claimed_today: false, amount: 300, today: "2026-12-02" } } },
    { body: { code: 0, message: "success", data: { amount: 300 } } },
    { body: { code: 0, message: "success", data: { id: 106, username: "demo_xingchi", balance: 2300.25 } } }
  ], {
    site: { id: "xingchi", name: "星驰API", origin: "https://xingchiapi.com", protocol: "sub2api-user-checkin", resetHour: 0 }
  }, {
    location: { origin: "https://xingchiapi.com" },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, val) => store.set(key, val) }
  });
  assert.equal(result.status, "success");
  assert.equal(store.get("auth_token"), "NEW_XINGCHI_SECRET");
  assert.equal(store.get("refresh_token"), "ROTATED_REFRESH_SECRET");
  assert.equal(requests[0].url, "https://xingchiapi.com/api/v1/auth/refresh");
  assert.equal(requests[2].url, "https://xingchiapi.com/api/v1/user/checkin?timezone=Asia%2FShanghai");
  assert.equal(requests[3].url, "https://xingchiapi.com/api/v1/user/checkin");
  assert.equal(result.rewardQuota, 300 * 500_000);
});

test("ChatflowsAI (resetHour=12) 在正午前使用上一日 period_key 并正确处理 409 已领取响应", async () => {
  // 2026-12-02T03:00:00Z = 2026-12-02 11:00 CST (正午 12:00 前，仍属 2026-12-01 周期)
  const beforeNoon = Date.parse("2026-12-02T03:00:00Z");
  class MorningDate extends Date {
    constructor(...args) { super(...(args.length ? args : [beforeNoon])); }
    static now() { return beforeNoon; }
  }
  const store = new Map([
    ["auth_token", "CHATFLOWS_SECRET"],
    ["auth_user", JSON.stringify({ id: 107, email: "demo_user@example.com" })]
  ]);
  const { result } = await simulate([
    { body: { code: 0, message: "success", data: { id: 107, email: "demo_user@example.com", username: "", balance: 500.25 } } },
    { body: { code: 0, message: "success", data: { user_id: 107, balance: 500.25, period_key: "2026-12-01", amount: 50, can_checkin: true, checked_in: false, reset_hour: 12 } } },
    { status: 409, body: { code: 409, message: "本轮已签到" } },
    { body: { code: 0, message: "success", data: { id: 107, email: "demo_user@example.com", username: "", balance: 500.25 } } }
  ], {
    site: { id: "chatflows", name: "ChatflowsAI", origin: "https://ai.chatflowsai.com", protocol: "sub2api-custom-checkin", resetHour: 12 }
  }, {
    Date: MorningDate,
    location: { origin: "https://ai.chatflowsai.com" },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, val) => store.set(key, val) }
  });
  assert.equal(result.status, "already");
  assert.equal(result.day, "2026-12-01");
  assert.equal(result.rewardQuota, 50 * 500_000);
});

test("星驰探测只需账号验证成功，缺少余额也能识别网页令牌", async () => {
  const site = getSite("xingchi");
  const { result, requests } = await simulate([
    { body: { code: 0, data: { id: 107 } } }
  ], { site, operation: "probe", identityOnly: true }, {
    location: { origin: site.origin }, localStorage: { getItem: key => key === "auth_token" ? "TEST" : null }
  });
  assert.equal(result.status, "ready");
  assert.equal(result.webBearer, true);
  assert.deepEqual(requests.map(request => request.init.method), ["GET"]);
});

test("自动提取返回刷新后的 Access Token，刷新令牌不离开网页", async () => {
  const site = getSite("xingchi");
  const store = new Map([["auth_token", "EXPIRED_FIXTURE"], ["refresh_token", "REFRESH_FIXTURE"]]);
  const { result, requests } = await simulate([
    { status: 401, body: { code: 401 } },
    { body: { code: 0, data: { access_token: "FRESH_FIXTURE" } } },
    { body: { code: 0, data: { id: 107 } } }
  ], { site, operation: "probe", identityOnly: true, extractCredential: true }, {
    location: { origin: site.origin },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) }
  });
  assert.equal(result.detectedCredential.token, "FRESH_FIXTURE");
  assert.doesNotMatch(JSON.stringify(result), /REFRESH_FIXTURE|EXPIRED_FIXTURE/);
  assert.deepEqual(requests.map(request => request.init.method), ["GET", "POST", "GET"]);
});

test("星驰普通余额刷新也提取续期令牌，只有显式内部提取时才返回且不带刷新令牌", async () => {
  for (const extractCredential of [true, false]) {
    const site = getSite("xingchi");
    const store = new Map([["auth_token", "EXPIRED_FIXTURE"], ["refresh_token", "REFRESH_FIXTURE"]]);
    const { result, requests } = await simulate([
      { status: 401, body: { code: 401 } },
      { body: { code: 0, data: { access_token: "FRESH_FIXTURE" } } },
      { body: { code: 0, data: { id: 107, balance: 3 } } }
    ], { site, operation: "probe", extractCredential }, {
      location: { origin: site.origin },
      localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) }
    });
    assert.equal(result.status, "ready");
    assert.equal(result.detectedCredential?.token, extractCredential ? "FRESH_FIXTURE" : undefined);
    assert.doesNotMatch(JSON.stringify(result), /REFRESH_FIXTURE|EXPIRED_FIXTURE/);
    assert.deepEqual(requests.map(request => request.init.method), ["GET", "POST", "GET"]);
  }
});

test("ChatflowsAI 签到状态缺失、周期过期、重置时间或用户不符时停止提交", async () => {
  const site = getSite("chatflows");
  for (const patch of [{ checked_in: null }, { period_key: "2026-12-01" }, { reset_hour: 0 }, { user_id: 108 }]) {
    const { result, requests } = await simulate([
      { body: { code: 0, data: { id: 107, balance: 20 } } },
      { body: { code: 0, data: { checked_in: false, period_key: "2026-12-02", reset_hour: 12, ...patch } } }
    ], { site }, {
      location: { origin: site.origin }, localStorage: { getItem: key => key === "auth_token" ? "TEST" : null }
    });
    assert.equal(result.status, patch.user_id ? "account_changed" : "interface_changed");
    assert.deepEqual(requests.map(request => request.init.method), ["GET", "GET"]);
  }
});

test("AgentRouter (newapi-relogin) 今日 type=4 日志已有签到记录时直接确认且不登出", async () => {
  const store = new Map([["user", JSON.stringify({ id: 108, username: "demo_agent" })]]);
  const { result, requests } = await simulate([
    { body: { success: true, data: { id: 108, username: "demo_agent", quota: 62_500_000, used_quota: 10_000_000 } } },
    { body: { success: true, data: { total: 1, items: [{ id: 12, type: 4, content: "每日签到成功，增加额度 ＄25.000000 额度" }] } } }
  ], {
    site: { id: "agentrouter", name: "AgentRouter", origin: "https://agentrouter.org", protocol: "newapi-relogin", resetHour: 0 },
    credentials: { username: "user@example.com", password: "MY_RELOGIN_SECRET_PASS" }
  }, {
    location: { origin: "https://agentrouter.org" },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, val) => store.set(key, val) }
  });
  assert.equal(result.status, "already");
  assert.equal(result.serverCheckedIn, true);
  assert.equal(result.rewardQuota, 12_500_000);
  assert.equal(requests.length, 2);
  assert.equal(requests.some(r => r.url.includes("/logout") || r.url.includes("/login")), false);
  assert.equal(JSON.stringify(result).includes("SECRET"), false);
});

test("AgentRouter 今日未签到时自动登出并重新登录领取 $25，且不泄露密码", async () => {
  const store = new Map([["user", JSON.stringify({ id: 108, username: "demo_agent" })]]);
  const { result, requests } = await simulate([
    { body: { success: true, data: { id: 108, username: "demo_agent", quota: 50_000_000, used_quota: 10_000_000 } } },
    { body: { success: true, data: { total: 0, items: [] } } },
    { body: { success: true, data: { turnstile_check: false } } },
    { body: { success: true, message: "" } },
    { body: { success: true, data: { id: 108, username: "demo_agent", quota: 62_500_000, used_quota: 10_000_000, checked_in: true } } },
    { body: { success: true, data: { id: 108, username: "demo_agent", quota: 62_500_000, used_quota: 10_000_000 } } },
    { body: { success: true, data: { total: 1, items: [{ id: 13, type: 4, content: "每日签到成功，增加额度 ＄25.000000 额度" }] } } }
  ], {
    site: { id: "agentrouter", name: "AgentRouter", origin: "https://agentrouter.org", protocol: "newapi-relogin", resetHour: 0 },
    credentials: { username: "user@example.com", password: "MY_RELOGIN_SECRET_PASS" }
  }, {
    setTimeout: callback => { queueMicrotask(callback); return 1; },
    clearTimeout: () => {},
    location: { origin: "https://agentrouter.org" },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, val) => store.set(key, val) }
  });
  assert.equal(result.status, "success");
  assert.equal(result.posted, true);
  assert.equal(result.serverCheckedIn, true);
  assert.equal(result.balanceBeforeQuota, 50_000_000);
  assert.equal(result.balanceQuota, 62_500_000);
  assert.equal(result.rewardQuota, 12_500_000);
  assert.equal(requests[3].url, "https://agentrouter.org/api/user/logout");
  assert.equal(requests[4].url, "https://agentrouter.org/api/user/login?turnstile=");
  assert.equal(requests[4].init.method, "POST");
  assert.equal(JSON.parse(store.get("user")).checked_in, true);
  assert.equal(JSON.stringify(result).includes("SECRET"), false);
});

test("AgentRouter 开启 Turnstile 时在登出前中止，不把用户踢下线", async () => {
  const store = new Map([["user", JSON.stringify({ id: 108, username: "demo_agent" })]]);
  const { result, requests } = await simulate([
    { body: { success: true, data: { id: 108, username: "demo_agent", quota: 50_000_000, used_quota: 0 } } },
    { body: { success: true, data: { total: 0, items: [] } } },
    { body: { success: true, data: { turnstile_check: true } } }
  ], {
    site: { id: "agentrouter", name: "AgentRouter", origin: "https://agentrouter.org", protocol: "newapi-relogin", resetHour: 0 },
    credentials: { username: "user@example.com", password: "MY_RELOGIN_SECRET_PASS" }
  }, {
    location: { origin: "https://agentrouter.org" },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, val) => store.set(key, val) }
  });
  assert.equal(result.status, "verification_required");
  assert.equal(requests.some(r => r.url.includes("/logout")), false);
});

test("AgentRouter 密码错误返回不可自动重试的 login_required，避免反复触发锁定", async () => {
  const store = new Map();
  const { result } = await simulate([
    { body: { success: true, data: { turnstile_check: false } } },
    { body: { success: false, message: "用户名或密码错误" } }
  ], {
    site: { id: "agentrouter", name: "AgentRouter", origin: "https://agentrouter.org", protocol: "newapi-relogin", resetHour: 0 },
    credentials: { username: "user@example.com", password: "WRONG_SECRET_PASSWORD" }
  }, {
    location: { origin: "https://agentrouter.org" },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, val) => store.set(key, val) }
  });
  assert.equal(result.status, "login_required");
  assert.equal(result.retryable, false);
  assert.equal(JSON.stringify(result).includes("SECRET"), false);
});

test("轻享AI (sub2api-check-in) 调用 /api/v1/check-in/status 与 /api/v1/check-in 并核对连签与锦鲤奖励", async () => {
  const store = new Map([
    ["auth_token", "QINGXIANG_ACCESS_SECRET"],
    ["refresh_token", "QINGXIANG_REFRESH_SECRET"],
    ["auth_user", JSON.stringify({ id: 209, email: "641770806@qq.com" })]
  ]);
  const { result, requests } = await simulate([
    { body: { code: 0, message: "success", data: { id: 209, email: "641770806@qq.com", username: "", balance: 35 } } },
    { body: { code: 0, message: "success", data: { enabled: true, checked_in_today: false, check_in_date: "2026-12-02", today_reward: 5.25, current_streak: 1, balance: 35 } } },
    { body: { code: 0, message: "success", data: { already_checked_in: false, reward_amount: 5.25, koi_win: { won: true, amount: 2 } } } },
    { body: { code: 0, message: "success", data: { id: 209, email: "641770806@qq.com", username: "", balance: 42.25 } } }
  ], {
    site: { id: "qingxiang", name: "轻享AI", origin: "https://gogo.aiqingxiang.xyz", protocol: "sub2api-check-in", resetHour: 0 }
  }, {
    location: { origin: "https://gogo.aiqingxiang.xyz" },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, val) => store.set(key, val) }
  });
  assert.equal(result.status, "success");
  assert.equal(result.account.id, "209");
  assert.equal(result.account.username, "641770806");
  assert.equal(result.balanceBeforeQuota, 35 * 500_000);
  assert.equal(result.balanceQuota, Math.round(42.25 * 500_000));
  assert.equal(result.rewardQuota, Math.round(7.25 * 500_000));
  assert.equal(requests[1].url, "https://gogo.aiqingxiang.xyz/api/v1/check-in/status?timezone=Asia%2FShanghai");
  assert.equal(requests[2].url, "https://gogo.aiqingxiang.xyz/api/v1/check-in");
  assert.equal(JSON.stringify(result).includes("SECRET"), false);
});

test("轻享AI 当日已签到时直接返回 already 且不发 POST", async () => {
  const store = new Map([
    ["auth_token", "QINGXIANG_ACCESS_SECRET"],
    ["auth_user", JSON.stringify({ id: 209, email: "641770806@qq.com" })]
  ]);
  const { result, requests } = await simulate([
    { body: { code: 0, message: "success", data: { id: 209, email: "641770806@qq.com", balance: 40.25 } } },
    { body: { code: 0, message: "success", data: { enabled: true, checked_in_today: true, check_in_date: "2026-12-02", today_reward: 5.25 } } }
  ], {
    site: { id: "qingxiang", name: "轻享AI", origin: "https://gogo.aiqingxiang.xyz", protocol: "sub2api-check-in", resetHour: 0 }
  }, {
    location: { origin: "https://gogo.aiqingxiang.xyz" },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, val) => store.set(key, val) }
  });
  assert.equal(result.status, "already");
  assert.equal(result.serverCheckedIn, true);
  assert.equal(result.rewardQuota, Math.round(5.25 * 500_000));
  assert.equal(requests.length, 2);
});

async function keyRuo(messages, { reply, ...options } = {}) {
  const site = getSite("keyruo");
  let clicked = 0;
  const bubbles = [];
  const addBubble = (text, time = timestamp) => {
    const mid = String(bubbles.length + 1);
    bubbles.push({
      innerText: text,
      getAttribute: attr => attr === "data-mid" ? mid : attr === "data-timestamp" ? String(time / 1000) : null
    });
  };
  addBubble("KEY RUO 活动玩法 每日签到 每天签到 +100 积分 怎么用");
  for (const { text, time } of messages) addBubble(text, time);
  const checkinButton = {
    textContent: "✅ 每日签到",
    disabled: false,
    click: () => {
      clicked++;
      if (reply) addBubble(reply);
    }
  };
  const chatRoot = {
    querySelectorAll: sel => sel.includes(".bubble") ? [...bubbles] : sel.includes("button") ? [checkinButton] : []
  };
  const { result } = await simulate([], { site, ...options }, {
    setTimeout: callback => { queueMicrotask(callback); return 1; },
    location: { origin: site.origin, hash: "#@keyruobot" },
    localStorage: { getItem: key => key === "user_auth" ? JSON.stringify({ id: 778899 }) : null },
    document: {
      body: { innerText: "KEY RUO" },
      querySelector: sel => {
        if (sel.includes(".peer-title")) return { textContent: "keyruo" };
        if (sel.includes("#column-center .chat")) return chatRoot;
        if (sel.includes("#page-chats")) return { style: { display: "" } };
        return null;
      },
      querySelectorAll: () => []
    }
  });
  return { result, clicked };
}

test("KEY RUO 忽略规则菜单和昨天的余额，点击每日签到按钮并识别机器人回复", async () => {
  const { result, clicked } = await keyRuo([
    { text: "签到成功！+300 积分，当前积分：900", time: timestamp - 86_400_000 }
  ], { reply: "签到成功！+100 积分（连续 1 天）" });
  assert.equal(clicked, 1);
  assert.equal(result.status, "success");
  assert.equal(result.account.id, "778899");
  assert.equal(result.serverCheckedIn, true);
  assert.equal(result.noBalanceFeed, true);
  assert.equal(result.balanceQuota, null);
  assert.equal(result.rewardQuota, 100 * 500_000);
});

test("KEY RUO 当日已有机器人签到成功消息时直接确认 already 且不重复点击", async () => {
  const { result, clicked } = await keyRuo([{ text: "签到成功！+300 积分（连续 3 天）" }]);
  assert.equal(clicked, 0);
  assert.equal(result.status, "already");
  assert.equal(result.serverCheckedIn, true);
  assert.equal(result.rewardQuota, 300 * 500_000);
});

test("KEY RUO 刷新和本地已签检查都能从当天回复补回奖励，保留最新积分余额", async () => {
  const messages = [
    { text: "签到成功！获得了 300 积分，当前积分：1,200" },
    { text: "今天已经签到，明天再来" },
    { text: "我的积分：1,150" }
  ];
  for (const operation of ["probe", "checkin"]) {
    const { result, clicked } = await keyRuo(messages, { operation, completed: { "778899": "2026-12-02" } });
    assert.equal(clicked, 0);
    assert.equal(result.status, "already");
    assert.equal(result.serverCheckedIn, true);
    assert.equal(result.rewardQuota, 300 * 500_000);
    assert.equal(result.balanceQuota, 1_150 * 500_000);
  }
});

test("KEY RUO 只读刷新区分签到奖励、零余额和活动说明，不沿用昨天的签到", async () => {
  const read = async messages => {
    const { result, clicked } = await keyRuo(messages, { operation: "probe" });
    assert.equal(clicked, 0);
    return result;
  };
  const yesterday = { text: "签到成功！+300 积分，当前积分：900", time: timestamp - 86_400_000 };
  const pending = await read([yesterday, { text: "新人礼包领取成功！+100 积分" }]);
  assert.equal(pending.status, "ready");
  assert.equal(pending.rewardQuota, undefined);
  const reward = await read([yesterday, { text: "签到成功！积分 ＋１００" }]);
  assert.equal(reward.rewardQuota, 100 * 500_000);
  assert.equal(reward.balanceQuota, null);
  const points = await read([{ text: "签到成功！获得 积分：300" }]);
  assert.equal(points.rewardQuota, 300 * 500_000);
  assert.equal(points.balanceQuota, null);
  const spent = await read([{ text: "今日已签到，当前余额：0 积分" }]);
  assert.equal(spent.balanceQuota, 0);
  assert.equal(spent.rewardQuota, null);
});
