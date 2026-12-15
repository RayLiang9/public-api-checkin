import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readKeyRuoBalance } from "../lib/keyruo-balance.js";
import { getSite } from "../lib/sites.js";

async function run(responses, token = "ACCESS_TOKEN") {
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
  const result = await vm.runInNewContext(`(${readKeyRuoBalance.toString()})(${JSON.stringify({ site })})`, context);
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
