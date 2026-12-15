import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readKeyRuoBalance } from "../lib/keyruo-balance.js";
import { getSite } from "../lib/sites.js";

async function run(responses, token = "ACCESS_TOKEN", options = {}) {
  const calls = [];
  const context = {
    location: { origin: "https://www.keyruo.com", pathname: "/" },
    localStorage: { getItem: key => key === "auth_token" ? token : null },
    AbortSignal,
    fetch: async (url, init) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (!next) throw new Error("Unexpected request");
      const status = next.status ?? 200;
      return {
        status,
        ok: status >= 200 && status < 300,
        json: async () => next.body
      };
    }
  };
  const site = { ...getSite("keyruo"), origin: "https://www.keyruo.com" };
  const result = await vm.runInNewContext(`(${readKeyRuoBalance.toString()})(${JSON.stringify({ site, ...options })})`, context);
  return { result: JSON.parse(JSON.stringify(result)), calls };
}

test("KEY RUO 余额通过认证只读用户接口读取，并校验用户与余额", async () => {
  const { result, calls } = await run([{ body: { code: 0, data: { id: 42, username: "alice", balance: 12.5 } } }]);
  assert.deepEqual(result, { status: "ready", quota: 6_250_000, account: { id: "42", username: "alice" } });
  assert.equal(calls[0].url, "https://www.keyruo.com/api/v1/auth/me");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.Authorization, "Bearer ACCESS_TOKEN");
  assert.equal(calls[0].init.headers["X-User-UI-Request"], "1");
});

test("KEY RUO 账号显示优先使用官网用户名、昵称或完整邮箱，探测与刷新保持一致", async () => {
  for (const [profile, expected] of [
    [{ username: " alice ", email: "alice@example.com" }, "alice"],
    [{ username: "  ", display_name: "Alice" }, "Alice"],
    [{ username: "", nickname: "昵称" }, "昵称"],
    [{ username: "", email: "alice@example.com" }, "alice@example.com"],
    [{ username: 42 }, ""]
  ]) {
    for (const identityOnly of [false, true]) {
      const { result, calls } = await run([{ body: { code: 0, data: { id: 42, balance: 5, ...profile } } }],
        "ACCESS_TOKEN", { identityOnly });
      assert.deepEqual(result.account, { id: "42", username: expected });
      assert.equal(calls.length, 1);
      assert.equal(JSON.stringify(result).includes("ACCESS_TOKEN"), false);
    }
  }
});

test("KEY RUO 今日官网扣费独立于积分，统计不可用不影响余额，身份探测不查询用量", async () => {
  for (const cost of [0, "1.25", null]) {
    const { result, calls } = await run([
      { body: { code: 0, data: { id: 42, balance: 5 } } },
      { body: { code: 0, data: { total_actual_cost: cost, total_cost: 999 } } }
    ], "ACCESS_TOKEN", { includeUsage: true });
    assert.equal(result.quota, 2500000);
    assert.equal(result.dailyUsage.quota, cost === 0 ? 0 : cost === "1.25" ? 625000 : null);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call.init.method === "GET"));
    assert.equal(JSON.stringify(result).includes("ACCESS_TOKEN"), false);
  }
  const detected = await run([{ body: { code: 0, data: { id: 42 } } }], "ACCESS_TOKEN", { identityOnly: true, includeUsage: true });
  assert.equal(detected.calls.length, 1);
  assert.equal(detected.result.dailyUsage, undefined);
});

test("KEY RUO 访问令牌过期或缺失时提示登录，余额查询不写入网站", async () => {
  const { result, calls } = await run([{ status: 401 }]);
  assert.equal(result.status, "login_required");
  assert.deepEqual(calls.map(call => call.init.method), ["GET"]);
  const missing = await run([], null);
  assert.equal(missing.result.status, "login_required");
  assert.equal(missing.calls.length, 0);
});

test("KEY RUO 余额查询不泄露或保存令牌到结果", async () => {
  const { result } = await run([{ body: { code: 0, data: { id: 42, balance: -1 } } }]);
  assert.deepEqual(result, { status: "unavailable" });
  assert.equal(JSON.stringify(result).includes("ACCESS_TOKEN"), false);
});
