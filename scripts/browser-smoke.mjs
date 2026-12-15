import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { dayKey, SITES, STORAGE_KEY, syncTopLevelAliases } from "../lib/core.js";

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require("playwright"); } catch {
  playwright = require("/opt/homebrew/lib/node_modules/playwright");
}
const root = resolve(import.meta.dirname, "..");
const artifacts = resolve(root, "artifacts");
mkdirSync(artifacts, { recursive: true });
const profile = mkdtempSync(resolve(tmpdir(), "public-api-checkin-test-"));
const errors = [];
const context = await playwright.chromium.launchPersistentContext(profile, {
  channel: "chromium", headless: true, locale: "en-US",
  args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`,
    "--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server"],
  viewport: { width: 380, height: 760 }
});

try {
  let signInRequests = 0;
  let checkedInServer = false;
  let quota = 500_000;
  let mode = "success";
  const user = { id: 101, username: "local_test_account", role: 1 };
  const json = value => ({ status: 200, contentType: "application/json", body: JSON.stringify(value) });
  await context.route("https://anyrouter.top/**", async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/api/user/auth/refresh") {
      assert.equal(route.request().method(), "POST");
      if (mode === "challenge") {
        return route.fulfill({ status: 403, contentType: "text/html", body: "<html><body>请完成浏览器验证 captcha</body></html>" });
      }
      if (mode === "expired") {
        return route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ success: false, message: "Session expired!" }) });
      }
      return route.fulfill(json({
        success: true,
        data: {
          access_token: "MOCK_BEARER_ACCESS_TOKEN",
          token_type: "Bearer",
          access_expires_at: Math.floor(Date.now() / 1000) + 900,
          user,
          session: { sid: "sid_mock_1", current: true }
        }
      }));
    }
    if (path === "/api/user/self") {
      if (mode === "expired" && route.request().headers()["authorization"] === "Bearer MOCK_BEARER_ACCESS_TOKEN") {
        return route.fulfill({ ...json({ success: false, message: "Session expired!" }), status: 401 });
      }
      assert.equal(route.request().headers()["authorization"], mode === "expired" ? "Bearer MANUAL_MOCK" : "Bearer MOCK_BEARER_ACCESS_TOKEN");
      return route.fulfill(json({ success: true, data: { ...user, quota, used_quota: 0 } }));
    }
    if (path === "/api/user/checkin" && route.request().method() === "GET") {
      assert.equal(route.request().headers()["authorization"], "Bearer MOCK_BEARER_ACCESS_TOKEN");
      return route.fulfill(json({
        success: true,
        data: {
          enabled: true,
          stats: {
            checked_in_today: checkedInServer,
            total_checkins: checkedInServer ? 1 : 0,
            records: checkedInServer ? [{ checkin_date: dayKey(), quota_awarded: 12_500_000 }] : []
          }
        }
      }));
    }
    if (path === "/api/user/checkin" && route.request().method() === "POST") {
      assert.equal(route.request().headers()["authorization"], "Bearer MOCK_BEARER_ACCESS_TOKEN");
      signInRequests++;
      checkedInServer = true;
      if (mode !== "pending") quota += 12_500_000;
      return route.fulfill(json({
        success: true,
        message: "签到成功",
        data: { checkin_date: dayKey(), quota_awarded: 12_500_000 }
      }));
    }
    if (mode === "challenge") {
      return route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>请完成浏览器验证 captcha</body></html>" });
    }
    return route.fulfill({
      status: 200,
      contentType: "text/html",
      headers: { "Set-Cookie": "new_api_has_session=1; Path=/" },
      body: `<!doctype html><html lang="zh-CN"><head><title>AnyRouter Local Fixture</title></head><body><div id="root">Any Router 个人资料</div></body></html>`
    });
  });

  let worker = context.serviceWorkers()[0];
  if (!worker) worker = await context.waitForEvent("serviceworker");
  // Chromium can start a tabs.create navigation before Playwright attaches its routes.
  await worker.evaluate(() => {
    const createTab = chrome.tabs.create.bind(chrome.tabs);
    chrome.tabs.create = async ({ url, ...options }) => {
      const tab = await createTab({ ...options, url: "about:blank" });
      return chrome.tabs.update(tab.id, { url });
    };
  });
  const extensionId = worker.url().split("/")[2];
  const popup = await context.newPage();
  popup.on("pageerror", error => errors.push(error.message));
  const waitUntil = async callback => {
    for (let attempt = 0; attempt < 250; attempt++) {
      if (await callback()) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    console.log(JSON.stringify({ popup: await popup.locator("body").innerText(), state: await state() }, null, 2));
    throw new Error("Browser check timed out");
  };
  const state = () => worker.evaluate(async key => (await chrome.storage.local.get(key))[key], STORAGE_KEY);
  const resetAnyRouter = async (patch = {}) => {
    const value = await state();
    Object.assign(value.sites.anyrouter, { completed: {} }, patch);
    await worker.evaluate(data => chrome.storage.local.set(data), { [STORAGE_KEY]: syncTopLevelAliases(value) });
  };
  await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
  await waitUntil(async () => (await state())?.settings);
  await waitUntil(async () => !(await state())?.running);
  await waitUntil(() => popup.locator("#site-enabled").isEnabled());
  assert.equal(await popup.locator("#site-enabled").isChecked(), false);
  assert.equal(await popup.locator("#check-all").isDisabled(), true);
  assert.equal(await popup.locator(".site-card").count(), 0);
  assert.equal(await popup.locator("#other-site").inputValue(), "anyrouter");
  assert.equal(await popup.locator("#enabled, #time, #next-run").count(), 0);
  assert.equal(signInRequests, 0);
  assert.equal(await popup.locator("#locale-select").inputValue(), "zh-CN");
  assert.equal(await popup.locator("html").getAttribute("lang"), "zh-CN");
  assert.equal((await popup.locator("#check-label").textContent()).trim(), "签到或核对");
  for (const { id: siteId, host } of SITES) {
    await popup.locator("#other-site").selectOption(siteId);
    await waitUntil(async () => (await popup.locator("#site-host").textContent()).includes(host));
    assert.equal((await popup.locator("#check-label").textContent()).trim(), "签到或核对", `${siteId} button label`);
  }
  await popup.locator("#other-site").selectOption("anyrouter");
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "AnyRouter 未加入全部签到");
  await popup.screenshot({ path: resolve(artifacts, "popup-empty.png"), fullPage: true });

  for (const [locale, text, single] of [["zh-TW", "全部簽到", "簽到或核對"], ["en", "Check all", "Check in or verify"], ["zh-CN", "全部签到", "签到或核对"]]) {
    await popup.locator("#locale-select").selectOption(locale);
    await waitUntil(async () => await popup.locator("html").getAttribute("lang") === locale);
    assert.equal(await popup.locator("#check-all").textContent(), text);
    await popup.reload();
    await waitUntil(async () => await popup.locator("#locale-select").inputValue() === locale);
    assert.equal(await popup.locator("#check-all").textContent(), text);
    assert.equal(await popup.locator("#check-label").textContent(), single);
  }
  await popup.locator("#site-order-section summary").click();
  const down = popup.locator('#site-order-list button[data-site-id="anyrouter"][data-direction="1"]');
  await down.click();
  await waitUntil(async () => (await state()).settings.siteOrder[0] === "omniai");
  await waitUntil(() => popup.locator("#locale-select").isEnabled());
  assert.equal(await popup.locator("#other-site option").nth(1).getAttribute("value"), "omniai");
  await popup.reload();
  await waitUntil(async () => await popup.locator("#other-site option").nth(1).getAttribute("value") === "omniai");
  assert.equal(signInRequests, 0);
  assert.equal((await state()).history.length, 0);
  await popup.locator("#site-order-section summary").click();
  await popup.locator('#site-order-list button[data-site-id="anyrouter"][data-direction="-1"]').click();
  await waitUntil(async () => (await state()).settings.siteOrder[0] === "anyrouter");
  await waitUntil(() => popup.locator("#locale-select").isEnabled());
  await popup.locator("#site-order-list li").nth(0).dragTo(popup.locator("#site-order-list li").nth(2));
  await waitUntil(async () => (await state()).settings.siteOrder[0] === "omniai");
  await waitUntil(() => popup.locator("#locale-select").isEnabled());
  assert.equal(await popup.locator("#other-site option").nth(1).getAttribute("value"), "omniai");
  await popup.locator("#site-order-list li").nth(2).dragTo(popup.locator("#site-order-list li").nth(0));
  await waitUntil(async () => (await state()).settings.siteOrder[0] === "anyrouter");
  await waitUntil(() => popup.locator("#locale-select").isEnabled());
  await popup.locator("#site-order-section summary").click();

  await popup.locator("#site-enabled").check();
  await waitUntil(() => popup.locator("#check-all").isEnabled());
  await popup.reload();
  await waitUntil(() => popup.locator("#check-all").isEnabled());
  assert.equal(await popup.locator("#site-enabled").isChecked(), true);
  assert.equal(await popup.locator(".site-card").count(), 1);
  assert.equal(await popup.locator('#other-site option[value="anyrouter"]').count(), 0);
  const profilePage = await context.newPage();
  profilePage.on("pageerror", error => errors.push(error.message));
  await profilePage.goto("https://anyrouter.top/profile");
  assert.equal(signInRequests, 0);
  assert.equal((await state()).history.length, 0);
  const beforeManual = signInRequests;
  await popup.bringToFront();
  await popup.locator("#check-all").click();
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "今日额度已增加");
  assert.equal(signInRequests, beforeManual + 1);
  assert.equal((await state()).completed["101"], dayKey());
  assert.equal(await popup.locator("#check-label").textContent(), "签到或核对");
  assert.equal(await popup.locator("#balance").textContent(), "$26.00");
  assert.equal(await popup.locator("#quota-before").textContent(), "$1.00");
  assert.equal(await popup.locator("#quota-after").textContent(), "$26.00");
  assert.equal(await popup.locator("#quota-change").textContent(), "+$25.00");
  assert.equal(await popup.locator("#quota-records tr").count(), 1);
  assert.equal(profilePage.isClosed(), false);
  await popup.screenshot({ path: resolve(artifacts, "popup-success.png"), fullPage: true });

  await popup.locator("#check-now").click();
  await waitUntil(async () => (await state()).lastResult.cached === true && !(await state()).running);
  assert.equal(signInRequests, beforeManual + 1);

  await profilePage.close();
  checkedInServer = false;
  await resetAnyRouter();
  const beforeTemporary = signInRequests;
  await waitUntil(() => popup.locator("#check-now").isEnabled());
  await popup.locator("#check-now").click();
  await waitUntil(async () => signInRequests === beforeTemporary + 1 && !(await state()).running);
  const leftovers = await worker.evaluate(() => chrome.tabs.query({ url: "https://anyrouter.top/*" }));
  assert.equal(leftovers.length, 0);

  mode = "expired";
  await resetAnyRouter();
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "需要登录");
  assert.equal((await state()).lastResult.status, "login_required");
  assert.equal(signInRequests, beforeTemporary + 1);
  await popup.screenshot({ path: resolve(artifacts, "popup-login.png"), fullPage: true });

  await popup.locator("#access-token").waitFor();
  await popup.locator("#token-detect").click();
  await waitUntil(async () => (await popup.locator("#probe-result").textContent()).includes("需要登录"));
  await popup.locator("#access-token").fill("MANUAL_MOCK");
  await popup.locator("#token-save").click();
  await waitUntil(async () => (await popup.locator("#token-status").textContent()).includes("#101"));
  assert.equal(await popup.locator("#access-token").inputValue(), "MANUAL_MOCK");
  assert.equal(signInRequests, beforeTemporary + 1);
  assert.doesNotMatch(JSON.stringify(await state()), /MANUAL_MOCK/);
  await popup.locator("#token-panel summary").click();
  await popup.locator("#token-detect").click();
  await waitUntil(async () => (await popup.locator("#probe-result").textContent()).includes("已保存的 Access Token 可用"));
  assert.equal(signInRequests, beforeTemporary + 1);
  await popup.locator("#token-clear").click();
  await waitUntil(async () => (await popup.locator("#token-status").textContent()) === "自动识别登录状态");

  mode = "challenge";
  await resetAnyRouter();
  const beforeChallenge = signInRequests;
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "需要网页验证");
  assert.equal(signInRequests, beforeChallenge);
  assert.deepEqual((await state()).completed, {});
  await popup.screenshot({ path: resolve(artifacts, "popup-verification.png"), fullPage: true });

  const tabStops = [];
  await popup.locator("#check-now").focus();
  for (let index = 0; index < 3; index++) {
    tabStops.push(await popup.evaluate(() => document.activeElement.id));
    await popup.keyboard.press("Tab");
  }
  assert.deepEqual(tabStops, ["check-now", "open-console", ""]);

  mode = "pending";
  checkedInServer = false;
  await resetAnyRouter({ quotaRecords: [], history: [] });
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "额度到账待确认");
  assert.equal(await popup.locator("#check-label").textContent(), "签到或核对");
  assert.equal(await popup.locator("#quota-change").textContent(), "$0.00");
  await popup.screenshot({ path: resolve(artifacts, "popup-pending.png"), fullPage: true });
  quota += 12_500_000;
  const beforeProbe = signInRequests;
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "今日额度已增加");
  assert.equal(signInRequests, beforeProbe);
  assert.equal(await popup.locator("#quota-change").textContent(), "+$25.00");

  // Also verify pre-existing website check-in (e.g. user checked in on /profile before plugin ran today)
  mode = "success";
  checkedInServer = true;
  await resetAnyRouter({ quotaRecords: [], history: [] });
  const beforeAlreadyOnWeb = signInRequests;
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "今日已完成签到");
  assert.equal(signInRequests, beforeAlreadyOnWeb);

  const claims = [];
  let openMindsUser = 301;
  await context.route("https://xingchiapi.com/**", route => {
    const path = new URL(route.request().url()).pathname;
    assert.equal(route.request().method(), "GET");
    if (path === "/api/v1/auth/me") return route.fulfill(json({ code: 0, data: { id: 107, balance: 3.75 } }));
    return route.fulfill({ contentType: "text/html", body: `<div id="app"></div><script>localStorage.setItem('auth_token', 'XINGCHI_FIXTURE')</script>` });
  });
  await popup.locator("#other-site").selectOption("xingchi");
  await waitUntil(async () => (await popup.locator("#site-host").textContent()).includes("xingchiapi.com"));
  await popup.locator("#token-panel summary").click();
  await popup.locator("#token-detect").click();
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "XINGCHI_FIXTURE");
  const xingchiSession = await worker.evaluate(async () => chrome.storage.local.get("accountToken:xingchi"));
  assert.equal(xingchiSession["accountToken:xingchi"].userId, "107");
  await popup.reload();
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "XINGCHI_FIXTURE");
  assert.match(await popup.locator("#token-status").textContent(), /#107/);
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#balance").textContent()) === "$3.75");
  assert.doesNotMatch(JSON.stringify(await state()), /XINGCHI_FIXTURE/);

  await context.route("https://openminds.one/**", route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/custom/claim") return route.fulfill({ contentType: "text/html",
      body: `<div id="app"><iframe class="custom-embed-frame" src="/claim/?user_id=${openMindsUser}"></iframe></div>` });
    if (pathname === "/claim/") return route.fulfill({ contentType: "text/html; charset=utf-8", body: `
      <div id="bal"><div class="lg"><s class="c-d"></s><b id="daily">$7.25</b><s class="c-p"></s><b>$2.00</b></div></div>
      <div id="avail">可领 $12.75</div><div id="m1"></div>
      <button id="b1">领取</button><button id="b2" onclick="fetch('/invite')">领取邀请奖励</button>
      <script>
        history.replaceState(null, '', location.pathname);
        if (${openMindsUser === 301}) {
          avail.textContent = '今日额度已补满 $20';
          b1.disabled = true;
          b1.textContent = '明天再来';
        }
        b1.onclick = async () => {
          b1.disabled = true;
          await fetch('/daily');
          m1.textContent = '已到账 $12.75';
          setTimeout(() => {
            daily.textContent = '$20.00';
            avail.textContent = '今日额度已补满 $20';
            b1.textContent = '明天再来';
          }, 150);
        };
      </script>` });
    if (pathname !== "/favicon.ico") claims.push(pathname);
    return route.fulfill({ body: "" });
  });
  const saved = await state();
  saved.sites.openminds.lastResult = { status: "login_required", day: dayKey(), messageKey: "res.verifyAccountFailed" };
  await worker.evaluate(data => chrome.storage.local.set(data), { [STORAGE_KEY]: saved });
  await popup.locator("#other-site").selectOption("openminds");
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "OpenMinds 未加入全部签到");
  const probeWebsite = async () => {
    await popup.locator("#token-panel summary").click();
    assert.equal(await popup.locator("#access-token").isVisible(), true);
    await popup.locator("#token-detect").click();
    await waitUntil(async () => (await popup.locator("#probe-result").textContent()).includes("已识别网页登录"));
  };
  await probeWebsite();
  assert.deepEqual((await state()).sites.openminds.completed, {});
  assert.deepEqual(claims, []);
  assert.equal((await state()).settings.siteEnabled.openminds, false);
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "今日已完成签到");
  assert.equal(await popup.locator("#account").textContent(), "OpenMinds #301");
  assert.equal(await popup.locator("#balance").textContent(), "$9.25");
  assert.equal((await state()).sites.openminds.completed["301"], dayKey());
  assert.deepEqual(claims, []);
  openMindsUser = 302;
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#account").textContent()) === "OpenMinds #302");
  assert.deepEqual(claims, []);
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await popup.locator("#quota-change").textContent()) === "+$12.75");
  assert.deepEqual(claims, ["/daily"]);
  assert.equal((await state()).sites.openminds.completed["302"], dayKey());
  // A freshly opened fixture still offers the same claim. The local record must prevent a second click.
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await state()).sites.openminds.lastResult.cached === true);
  assert.deepEqual(claims, ["/daily"]);

  // Jarvis displays the offer inside the iframe and the available balance in the parent header.
  const perksActions = [];
  let available = "$10.25";
  await context.route("https://jarvisai.to/**", route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/v1/auth/me") return route.fulfill(json({ code: 0, data: { id: 407, balance: Number(available.slice(1)) } }));
    if (pathname === "/custom/perks") return route.fulfill({ contentType: "text/html; charset=utf-8", body: `
      <div id="app"><header><span>冻结金额</span><span>$50.00</span><span>可用余额</span><span>${available}</span></header>
       <iframe class="custom-embed-frame" src="/perks/?user_id=407"></iframe></div><script>localStorage.setItem('auth_token', 'JARVIS_FIXTURE')</script>` });
    if (pathname === "/perks/") return route.fulfill({ contentType: "text/html; charset=utf-8", body: `
      <div id="hello">用得越多，额度越多。</div><div id="ciamt">$340</div>
      <button onclick="fetch('/box')">开箱</button><button id="cib">签到领取 $340</button><div id="cim"></div>
      <script>
        history.replaceState(null, '', location.pathname);
        cib.onclick = async () => {
          cib.disabled = true;
          await fetch('/daily', { method: 'POST' });
          cim.textContent = '签到成功，$15.5 已到账（连续第 3 天），签到攒下的额度最多 $2000。右上角余额刷新页面后更新';
          cib.textContent = '今天已签到';
        };
      </script>` });
    if (pathname !== "/favicon.ico") perksActions.push(pathname);
    if (pathname === "/daily") available = "$25.75";
    return route.fulfill({ body: "" });
  });
  await popup.locator("#other-site").selectOption("jarvis");
  await waitUntil(async () => (await popup.locator("#site-host").textContent()) === "贾维斯公益站 (jarvisai.to)");
  await popup.locator("#token-panel summary").click();
  assert.equal(await popup.locator("#access-token").isVisible(), true);
  await popup.locator("#token-detect").click();
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "JARVIS_FIXTURE");
  await popup.locator("#other-site").selectOption("xingchi");
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "XINGCHI_FIXTURE");
  await popup.locator("#other-site").selectOption("jarvis");
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "JARVIS_FIXTURE");
  assert.deepEqual(perksActions, []);
  assert.equal(await popup.locator("#site-enabled").isChecked(), false);
  const tabsBeforeJarvisRefresh = await worker.evaluate(() => chrome.tabs.query({ url: "https://jarvisai.to/*" }));
  assert.equal(tabsBeforeJarvisRefresh.length, 0);
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#balance").textContent()) === "$10.25");
  assert.equal((await state()).sites.jarvis.lastResult.viaToken, true);
  assert.equal((await worker.evaluate(() => chrome.tabs.query({ url: "https://jarvisai.to/*" }))).length, 0);
  assert.deepEqual(perksActions, []);
  assert.deepEqual((await state()).sites.jarvis.completed, {});
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await popup.locator("#quota-change").textContent()) === "+$15.50");
  assert.equal(await popup.locator("#balance").textContent(), "$25.75");
  assert.equal((await state()).sites.jarvis.quotaRecords[0].reportedRewardQuota, 15.5 * 500_000);
  assert.equal((await state()).sites.jarvis.completed["407"], dayKey());
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await state()).sites.jarvis.lastResult.cached === true);
  assert.deepEqual(perksActions, ["/daily"]);
  assert.equal((await worker.evaluate(() => chrome.tabs.query({ url: "https://jarvisai.to/*" }))).length, 0);

  // Telegram may return only the check-in award, with the total in a later message.
  let platformBalance = 1234.56;
  await context.route(/^https:\/\/(?:www\.)?keyruo\.com\//, route => {
    const path = new URL(route.request().url()).pathname;
    assert.notEqual(path, "/dashboard");
    if (path === "/api/v1/auth/me") {
      assert.equal(route.request().method(), "GET");
      assert.equal(route.request().headers().authorization, "Bearer MOCK_KEYRUO");
      return route.fulfill(json({ code: 0, data: { id: 50, balance: platformBalance } }));
    }
    return route.fulfill({ contentType: "text/html", body: `<script>
      if (${platformBalance === null}) localStorage.removeItem('auth_token');
      else localStorage.setItem('auth_token', 'MOCK_KEYRUO');
    </script>` });
  });
  await context.route("https://web.telegram.org/**", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<div id="page-chats"><div id="column-center">
      <div class="chat-info"><div class="peer-title">KEY RUO</div></div>
      <div class="chat active">
        <div class="bubble" data-date="${dayKey()}">活动玩法 每天签到 +100 积分</div>
        <button onclick="this.dataset.clicked = 'yes'">每日签到</button>
        <div class="bubble" id="reply" data-date="${dayKey()}">签到成功！+300 积分（连续 3 天）</div>
      </div></div></div>
      <script>localStorage.setItem('user_auth', JSON.stringify({ id: 778899 }));</script>`
  }));
  const chat = await context.newPage();
  await chat.goto("https://web.telegram.org/k/#@keyruobot");
  await popup.bringToFront();
  await popup.locator("#other-site").selectOption("keyruo");
  await waitUntil(async () => (await popup.locator("#site-host").textContent()).includes("KEY RUO"));
  await popup.locator("#site-enabled").check();
  await popup.locator('.site-card[data-site-id="keyruo"]').waitFor();
  assert.equal((await state()).sites.keyruo.history.length, 0);
  await waitUntil(() => popup.locator("#locale-select").isEnabled());
  await popup.locator("#site-order-section summary").click();
  for (let index = 0; index < 6; index++) {
    await popup.locator('#site-order-list button[data-site-id="keyruo"][data-direction="-1"]').click();
    await waitUntil(() => popup.locator("#locale-select").isEnabled());
  }
  assert.deepEqual(await popup.locator(".site-card").evaluateAll(cards => cards.map(card => card.dataset.siteId)), ["keyruo", "anyrouter"]);
  await popup.reload();
  await waitUntil(async () => await popup.locator(".site-card").first().getAttribute("data-site-id") === "keyruo");
  assert.equal((await state()).sites.keyruo.history.length, 0);
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#refresh-balance").isEnabled()) && (await popup.locator("#balance").textContent()) === "$1,234.56");
  assert.equal(await popup.locator("#status-title").textContent(), "等待本轮签到");
  assert.equal(await popup.locator("#balance-label").textContent(), "平台余额");
  assert.equal(await popup.locator("#balance").textContent(), "$1,234.56");
  assert.equal(await popup.locator('[data-site-id="keyruo"] .site-card-balance').textContent(), "$1,234.56");
  assert.equal(await popup.locator("#quota-records td").count(), 0, "官网余额刷新不应生成 Telegram 签到额度记录");
  assert.equal((await state()).sites.keyruo.quotaRecords.length, 0);
  assert.equal((await state()).sites.keyruo.platformBalance.quota, 617_280_000);
  platformBalance = 0;
  await chat.locator(".chat.active").evaluate((el, date) => {
    const reply = document.createElement("div");
    reply.className = "bubble";
    reply.dataset.date = date;
    reply.textContent = "今日已签到，当前积分：1,250";
    el.append(reply);
  }, dayKey());
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await popup.locator("#balance").textContent()) === "$0.00"
    && (await popup.locator("#quota-after").textContent()) === "1,250 积分"
    && (await popup.locator("#quota-change").textContent()) === "+300 积分");
  assert.equal(await popup.locator("#balance-label").textContent(), "平台余额");
  assert.equal(await popup.locator("#change-label").textContent(), "签到奖励");
  assert.equal(await popup.locator("#quota-change").textContent(), "+300 积分");
  assert.equal(await popup.locator("#quota-after").textContent(), "1,250 积分");
  await chat.locator("#reply").evaluate(el => el.remove());
  platformBalance = null;
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#balance").textContent()) === "请登录 KEY RUO 官网" && await popup.locator("#refresh-balance").isEnabled());
  assert.equal(await popup.locator("#status-title").textContent(), "今日已完成签到");
  assert.equal(await popup.locator("#platform-link").getAttribute("href"), "https://www.keyruo.com/dashboard");
  assert.equal(await popup.locator("#quota-after").textContent(), "1,250 积分");
  assert.equal(await popup.locator("#quota-change").textContent(), "+300 积分");
  assert.equal((await worker.evaluate(() => chrome.tabs.query({ url: "https://*.keyruo.com/*" }))).length, 0);
  assert.equal(await chat.locator("button").getAttribute("data-clicked"), null);
  await chat.close();
  await popup.locator("#site-enabled").uncheck();
  await waitUntil(async () => await popup.locator("#other-site").inputValue() === "keyruo");
  assert.equal(await popup.locator(".site-card").count(), 1);
  assert.equal(await popup.locator("#quota-change").textContent(), "+300 积分");
  await popup.locator('.site-card[data-site-id="anyrouter"]').click();
  await waitUntil(async () => await popup.locator("#other-site").inputValue() === "");

  const widths = [320, 380, 768, 1024, 1440];
  for (const locale of ["en", "zh-TW", "zh-CN"]) {
    await popup.locator("#locale-select").selectOption(locale);
    await waitUntil(async () => await popup.locator("html").getAttribute("lang") === locale && await popup.locator("#locale-select").isEnabled());
    for (const width of widths) {
      await popup.setViewportSize({ width, height: 900 });
      const layout = await popup.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: window.innerWidth }));
      assert.ok(layout.scroll <= layout.viewport, `Horizontal overflow at ${width}px (${locale})`);
    }
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ extensionLoaded: true, manualCheckin: true, duplicatePrevented: true,
    temporaryTabClosed: true, userTabRetained: true, expiredLoginHandled: true,
    settingsPersisted: true, threeLanguages: true, customSiteOrder: true, manualBatchOnly: true, verificationHandled: true,
    dailyQuotaLedger: true, pendingCreditHandled: true, readonlyBalanceRefresh: true,
    preExistingWebsiteCheckinHandled: true, openMindsDailyClaim: true, jarvisDailyClaim: true, keyRuoPoints: true, keyboardTabStops: tabStops,
    widths, pageErrors: errors,
    screenshots: ["popup-empty.png", "popup-success.png", "popup-login.png", "popup-verification.png"] }, null, 2));
} finally {
  await context.close();
  rmSync(profile, { recursive: true, force: true });
}
