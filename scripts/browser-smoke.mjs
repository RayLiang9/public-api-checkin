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
    if (path === "/api/log/self/stat") {
      assert.equal(route.request().method(), "GET");
      assert.equal(url.searchParams.get("type"), "2");
      assert.equal(url.searchParams.get("start_timestamp"), String(Date.parse(`${dayKey()}T00:00:00+08:00`) / 1000));
      return route.fulfill(json({ success: true, data: { quota: 625000 } }));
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
  const setSiteEnabled = async (siteId, enabled) => {
    const wasOpen = await popup.locator("#site-manager-panel").isVisible();
    if (!wasOpen) await popup.locator("#site-manager-toggle").click();
    const input = popup.locator(`#site-manager-list input[data-site-id="${siteId}"]`);
    await input.setChecked(enabled);
    await waitUntil(async () => (await state()).settings.siteEnabled[siteId] === enabled
      && await input.isEnabled() && await input.isChecked() === enabled);
    if (!wasOpen) await popup.locator("#site-manager-toggle").click();
  };
  let temporarySiteId = null;
  const chooseSite = async siteId => {
    const wasEnabled = (await state()).settings.siteEnabled[siteId];
    await setSiteEnabled(siteId, true);
    await popup.locator(`.site-card[data-site-id="${siteId}"]`).click();
    const site = SITES.find(site => site.id === siteId);
    const displayHost = site.balanceOrigins?.length ? new URL(site.balanceOrigins[0]).hostname : site.host;
    await waitUntil(async () => (await popup.locator("#detail-site-host").textContent()) === displayHost);
    if (temporarySiteId && temporarySiteId !== siteId) await setSiteEnabled(temporarySiteId, false);
    temporarySiteId = wasEnabled ? null : siteId;
  };
  await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
  await waitUntil(async () => (await state())?.settings);
  await waitUntil(async () => !(await state())?.running);
  await waitUntil(() => popup.locator("#empty-sites").isVisible());
  assert.equal(await popup.locator("#site-details").isVisible(), false);
  assert.equal(await popup.locator("#site-manager-panel").isVisible(), false);
  assert.equal(await popup.locator("#check-all").isDisabled(), true);
  assert.equal(await popup.locator("#refresh-all").isDisabled(), true);
  assert.equal(await popup.locator(".site-card").count(), 0);
  assert.equal(await popup.locator("#other-site, #other-sites, #site-enabled, #add-sites-toggle, #site-order-toggle").count(), 0);
  assert.equal(await popup.locator("#enabled, #time, #next-run").count(), 0);
  assert.equal(signInRequests, 0);
  assert.equal(await popup.locator("#locale-select").inputValue(), "zh-CN");
  assert.equal(await popup.locator("html").getAttribute("lang"), "zh-CN");
  assert.equal((await popup.locator("#check-label").textContent()).trim(), "立即签到");
  await popup.screenshot({ path: resolve(artifacts, "popup-empty.png"), fullPage: true });

  for (const [locale, text, single] of [["zh-TW", "全部簽到", "立即簽到"], ["en", "Check all", "Check in"], ["zh-CN", "全部签到", "立即签到"]]) {
    await popup.locator("#locale-select").selectOption(locale);
    await waitUntil(async () => await popup.locator("html").getAttribute("lang") === locale);
    assert.equal(await popup.locator("#check-all").getAttribute("aria-label"), text);
    await popup.reload();
    await waitUntil(async () => await popup.locator("#locale-select").inputValue() === locale);
    assert.equal(await popup.locator("#check-all").getAttribute("aria-label"), text);
    assert.equal(await popup.locator("#check-label").textContent(), single);
  }
  await popup.locator("#open-site-manager").click();
  assert.equal(await popup.locator("#site-manager-toggle").getAttribute("aria-expanded"), "true");
  assert.equal(await popup.locator("#site-manager-list input").count(), SITES.length);
  assert.equal(await popup.locator("#site-manager-list input:checked").count(), 0);
  const down = popup.locator('#site-manager-list button[data-site-id="anyrouter"][data-direction="1"]');
  await down.click();
  await waitUntil(async () => (await state()).settings.siteOrder[0] === "omniai");
  await waitUntil(() => popup.locator("#locale-select").isEnabled());
  assert.equal(await popup.locator("#site-manager-list li").first().getAttribute("data-site-id"), "omniai");
  await popup.reload();
  await waitUntil(async () => await popup.locator("#site-manager-list li").first().getAttribute("data-site-id") === "omniai");
  assert.equal(signInRequests, 0);
  assert.equal((await state()).history.length, 0);
  await popup.locator("#site-manager-toggle").click();
  await popup.locator('#site-manager-list button[data-site-id="anyrouter"][data-direction="-1"]').click();
  await waitUntil(async () => (await state()).settings.siteOrder[0] === "anyrouter");
  await waitUntil(() => popup.locator("#locale-select").isEnabled());
  await popup.locator("#site-manager-list li").nth(0).dragTo(popup.locator("#site-manager-list li").nth(2));
  await waitUntil(async () => (await state()).settings.siteOrder[0] === "omniai");
  await waitUntil(() => popup.locator("#locale-select").isEnabled());
  assert.equal(await popup.locator("#site-manager-list li").first().getAttribute("data-site-id"), "omniai");
  await popup.locator("#site-manager-list li").nth(2).dragTo(popup.locator("#site-manager-list li").nth(0));
  await waitUntil(async () => (await state()).settings.siteOrder[0] === "anyrouter");
  await waitUntil(() => popup.locator("#locale-select").isEnabled());
  await setSiteEnabled("xingchi", true);
  await waitUntil(async () => (await state()).settings.siteEnabled.xingchi === true);
  await popup.locator('.site-card[data-site-id="xingchi"]').waitFor();
  assert.equal(await popup.locator('.site-card[data-site-id="xingchi"]').count(), 1);
  assert.equal(signInRequests, 0);
  await waitUntil(async () => (await popup.locator("#detail-site-host").textContent()).includes("xingchiapi.com"));
  await popup.screenshot({ path: resolve(artifacts, "popup-site-manager.png"), fullPage: true });
  await setSiteEnabled("xingchi", false);
  await waitUntil(async () => (await state()).settings.siteEnabled.xingchi === false);
  assert.equal(await popup.locator("#site-details").isVisible(), false);
  await popup.locator('#site-manager-list input[data-site-id="xingchi"]').focus();
  await popup.keyboard.press("Escape");
  assert.equal(await popup.locator("#site-manager-panel").isVisible(), false);
  assert.equal(await popup.locator("#site-manager-toggle").getAttribute("aria-expanded"), "false");
  assert.equal(await popup.locator("#site-manager-toggle").evaluate(button => button === document.activeElement), true);
  assert.equal(await popup.locator(".site-card").count(), 0);
  assert.equal(await popup.locator("#empty-sites").isVisible(), true);

  await setSiteEnabled("anyrouter", true);
  await waitUntil(() => popup.locator("#check-all").isEnabled());
  await popup.reload();
  await waitUntil(() => popup.locator("#check-all").isEnabled());
  assert.equal(await popup.locator('#site-manager-list input[data-site-id="anyrouter"]').isChecked(), true);
  assert.equal(await popup.locator(".site-card").count(), 1);
  assert.equal(await popup.locator("#site-details").isVisible(), true);
  assert.equal(await popup.locator('.site-card[data-selected="true"]').getAttribute("data-site-id"), "anyrouter");
  await worker.evaluate(async () => chrome.storage.local.set({
    "modelApiCredential:anyrouter": { endpoint: "https://models.example/v1", key: "MODEL_FIXTURE_SECRET" },
    "modelApiCatalog:anyrouter": { endpoint: "https://models.example/v1", models: ["alpha-chat", "beta-code"] }
  }));
  await popup.reload();
  await waitUntil(() => popup.locator("#check-all").isEnabled());
  await popup.locator("#tab-models").click();
  assert.equal(await popup.locator("#model-editor").isVisible(), false);
  assert.equal(await popup.locator("#model-saved-endpoint").textContent(), "https://models.example/v1");
  assert.equal(await popup.locator("#model-copy-saved-key").isVisible(), true);
  await popup.screenshot({ path: resolve(artifacts, "popup-model-api.png"), fullPage: true });
  await popup.evaluate(() => {
    window.copiedModelValues = [];
    navigator.clipboard.writeText = async value => { window.copiedModelValues.push(value); };
  });
  await popup.locator("#model-copy-saved-endpoint").click();
  await popup.locator("#model-copy-saved-key").click();
  await waitUntil(async () => (await popup.evaluate(() => window.copiedModelValues.length)) === 2);
  assert.deepEqual(await popup.evaluate(() => window.copiedModelValues), ["https://models.example/v1", "MODEL_FIXTURE_SECRET"]);
  assert.equal(await popup.locator("#model-key").inputValue(), "");
  assert.equal(await popup.locator("#model-list li").count(), 2);
  await popup.locator("#model-search").fill("beta");
  assert.deepEqual(await popup.locator("#model-list .model-name").allTextContents(), ["beta-code"]);
  await popup.locator("#model-search").fill("missing");
  assert.equal(await popup.locator("#model-empty").isVisible(), true);
  await popup.locator("#model-edit").click();
  assert.equal(await popup.locator("#model-editor").isVisible(), true);
  await popup.locator("#model-copy-key").click();
  await waitUntil(async () => (await popup.evaluate(() => window.copiedModelValues.length)) === 3);
  assert.equal(await popup.evaluate(() => window.copiedModelValues[2]), "MODEL_FIXTURE_SECRET");
  await popup.locator("#model-endpoint").fill("https://unsaved.example/v1");
  await popup.locator("#model-cancel").click();
  assert.equal(await popup.locator("#model-endpoint").inputValue(), "https://models.example/v1");
  assert.equal(await popup.locator("#model-editor").isVisible(), false);
  await popup.locator("#tab-account").click();
  await popup.keyboard.press("ArrowRight");
  assert.equal(await popup.locator("#tab-overview").getAttribute("aria-selected"), "true");
  await worker.evaluate(async () => chrome.storage.local.remove(["modelApiCredential:anyrouter", "modelApiCatalog:anyrouter"]));
  await popup.reload();
  await waitUntil(() => popup.locator("#check-all").isEnabled());
  await popup.locator("#tab-models").click();
  assert.equal(await popup.locator("#model-editor").isVisible(), true);
  assert.equal(await popup.locator("#model-saved-summary").isVisible(), false);
  await popup.locator("#tab-overview").click();
  const profilePage = await context.newPage();
  profilePage.on("pageerror", error => errors.push(error.message));
  await profilePage.goto("https://anyrouter.top/profile");
  assert.equal(signInRequests, 0);
  assert.equal((await state()).history.length, 0);
  const beforeManual = signInRequests;
  await popup.bringToFront();
  await popup.locator("#check-all").click();
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "今日已签到");
  assert.equal(signInRequests, beforeManual + 1);
  assert.equal((await state()).completed["101"], dayKey());
  assert.equal(await popup.locator("#check-label").textContent(), "核对状态");
  assert.equal(await popup.locator('.site-card[data-site-id="anyrouter"] .site-card-balance').textContent(), "$26.00");
  assert.equal(await popup.locator('.site-card[data-site-id="anyrouter"] .site-card-reward').textContent(), "+$25.00");
  assert.equal(profilePage.isClosed(), false);
  await popup.screenshot({ path: resolve(artifacts, "popup-success.png"), fullPage: true });

  await popup.locator("#check-now").click();
  await waitUntil(async () => (await state()).lastResult.cached === true && !(await state()).running);
  assert.equal(signInRequests, beforeManual + 1);

  await waitUntil(() => popup.locator("#refresh-all").isEnabled());
  await popup.locator("#refresh-all").click();
  await waitUntil(async () => (await popup.locator(".site-card-usage").textContent()) === "$1.25");
  assert.equal(await popup.locator('.site-card[data-site-id="anyrouter"] .site-card-usage').textContent(), "$1.25");
  assert.equal(await popup.locator(".site-card-state").count(), 0);
  assert.equal(signInRequests, beforeManual + 1);
  assert.equal((await state()).completed["101"], dayKey());
  await waitUntil(() => popup.locator("#refresh-all").isEnabled());
  await popup.screenshot({ path: resolve(artifacts, "popup-daily-usage.png"), fullPage: true });
  const usageState = await state();
  for (const patch of [{ day: "2000-01-01" }, { accountId: "999" }]) {
    const stale = structuredClone(usageState);
    Object.assign(stale.sites.anyrouter.dailyUsage, patch);
    await worker.evaluate(data => chrome.storage.local.set(data), { [STORAGE_KEY]: stale });
    await waitUntil(async () => (await popup.locator(".site-card-usage").textContent()) === "—");
  }
  await worker.evaluate(data => chrome.storage.local.set(data), { [STORAGE_KEY]: usageState });
  await waitUntil(async () => (await popup.locator(".site-card-usage").textContent()) === "$1.25");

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

  await popup.locator("#account-help").click();
  await popup.locator("#token-detect").click();
  await waitUntil(async () => (await popup.locator("#probe-result").textContent()).includes("需要登录"));
  await popup.locator("#token-manual").click();
  await popup.locator("#access-token").fill("MANUAL_MOCK");
  await popup.locator("#token-save").click();
  await waitUntil(async () => (await popup.locator("#token-status").textContent()).includes("#101"));
  assert.equal(await popup.locator("#access-token").inputValue(), "MANUAL_MOCK");
  assert.equal(signInRequests, beforeTemporary + 1);
  assert.doesNotMatch(JSON.stringify(await state()), /MANUAL_MOCK/);
  await popup.locator("#token-detect").click();
  await waitUntil(async () => (await popup.locator("#probe-result").textContent()).includes("已保存的 Access Token 可用"));
  assert.equal(signInRequests, beforeTemporary + 1);
  await popup.locator("#token-manual").click();
  await popup.locator("#token-clear").click();
  await waitUntil(async () => (await popup.locator("#token-status").textContent()) === "自动识别登录状态");

  mode = "challenge";
  await popup.locator("#tab-overview").click();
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
  assert.deepEqual(tabStops, ["check-now", "open-console", "link-source"]);

  mode = "pending";
  checkedInServer = false;
  await resetAnyRouter({ quotaRecords: [], history: [] });
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "今日已签到");
  assert.equal(await popup.locator("#check-label").textContent(), "核对状态");
  const pendingRecord = (await state()).quotaRecords[0];
  assert.equal(pendingRecord.beforeQuota, pendingRecord.afterQuota);
  await popup.screenshot({ path: resolve(artifacts, "popup-pending.png"), fullPage: true });
  quota += 12_500_000;
  const beforeProbe = signInRequests;
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await state()).quotaRecords[0].afterQuota === quota
    && await popup.locator("#refresh-balance").isEnabled());
  assert.equal(await popup.locator("#status-title").textContent(), "今日已签到");
  assert.equal(signInRequests, beforeProbe);

  // Also verify pre-existing website check-in (e.g. user checked in on /profile before plugin ran today)
  mode = "success";
  checkedInServer = true;
  await resetAnyRouter({ quotaRecords: [], history: [] });
  const beforeAlreadyOnWeb = signInRequests;
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "今日已签到");
  assert.equal(signInRequests, beforeAlreadyOnWeb);

  const claims = [];
  let openMindsUser = 301;
  let xingchiExpired = false;
  let xingchiPageLoads = 0;
  await context.route("https://xingchiapi.com/**", route => {
    const path = new URL(route.request().url()).pathname;
    assert.equal(route.request().method(), "GET");
    if (path === "/api/v1/auth/me") {
      if (xingchiExpired && route.request().headers().authorization === "Bearer XINGCHI_FIXTURE") {
        return route.fulfill({ ...json({ code: "TOKEN_EXPIRED" }), status: 401 });
      }
      return route.fulfill(json({ code: 0, data: { id: 107, balance: 3.75 } }));
    }
    if (path === "/api/v1/usage/stats") return route.fulfill(json({ code: 0, data: { total_actual_cost: 0 } }));
    xingchiPageLoads++;
    return route.fulfill({ contentType: "text/html", body: `<div id="app"></div><script>localStorage.setItem('auth_token', '${xingchiExpired ? "XINGCHI_RENEWED" : "XINGCHI_FIXTURE"}')</script>` });
  });
  await chooseSite("xingchi");
  await waitUntil(async () => (await popup.locator("#detail-site-host").textContent()).includes("xingchiapi.com"));
  await popup.locator("#tab-account").click();
  await popup.locator("#token-detect").click();
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "XINGCHI_FIXTURE");
  const xingchiSession = await worker.evaluate(async () => chrome.storage.local.get("accountToken:xingchi"));
  assert.equal(xingchiSession["accountToken:xingchi"].userId, "107");
  await popup.reload();
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "XINGCHI_FIXTURE");
  assert.match(await popup.locator("#token-status").textContent(), /#107/);
  await popup.locator("#tab-overview").click();
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator('.site-card[data-site-id="xingchi"] .site-card-balance').textContent()) === "$3.75");
  await waitUntil(() => popup.locator("#refresh-balance").isEnabled());
  xingchiExpired = true;
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "XINGCHI_RENEWED");
  await waitUntil(() => popup.locator("#refresh-balance").isEnabled());
  const loadsAfterRenewal = xingchiPageLoads;
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await state()).sites.xingchi.lastResult.viaToken === true && !(await state()).running);
  assert.equal(xingchiPageLoads, loadsAfterRenewal);
  await popup.reload();
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "XINGCHI_RENEWED");
  assert.doesNotMatch(JSON.stringify(await state()), /XINGCHI_FIXTURE/);

  await context.route("https://openminds.one/**", route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/custom/claim") return route.fulfill({ contentType: "text/html",
      body: `<script>localStorage.setItem('auth_user', JSON.stringify(${JSON.stringify({ id: openMindsUser,
        ...(openMindsUser === 301 ? { username: "openminds_alice" } : { username: "", email: "openminds_bob@example.com" }) })}));</script>
        <div id="app"><iframe class="custom-embed-frame" src="/claim/?user_id=${openMindsUser}"></iframe></div>` });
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
  await chooseSite("openminds");
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "等待本轮签到");
  const probeWebsite = async () => {
    await popup.locator("#tab-account").click();
    assert.equal(await popup.locator("#access-token").isVisible(), false);
    await popup.locator("#token-detect").click();
    await waitUntil(async () => (await popup.locator("#probe-result").textContent()).includes("已识别网页登录"));
    await popup.locator("#tab-overview").click();
  };
  await probeWebsite();
  assert.deepEqual((await state()).sites.openminds.completed, {});
  assert.deepEqual(claims, []);
  assert.equal((await state()).settings.siteEnabled.openminds, true);
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#status-title").textContent()) === "今日已签到");
  assert.equal(await popup.locator("#account").textContent(), "openminds_alice");
  assert.equal((await state()).sites.openminds.completed["301"], dayKey());
  assert.deepEqual(claims, []);
  openMindsUser = 302;
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#account").textContent()) === "openminds_bob@example.com");
  assert.deepEqual(claims, []);
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await popup.locator('.site-card[data-site-id="openminds"] .site-card-reward').textContent()) === "+$12.75");
  assert.deepEqual(claims, ["/daily"]);
  assert.equal((await state()).sites.openminds.completed["302"], dayKey());
  // A freshly opened fixture still offers the same claim. The local record must prevent a second click.
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await state()).sites.openminds.lastResult.cached === true);
  assert.deepEqual(claims, ["/daily"]);

  // Jarvis displays the offer inside the iframe and the available balance in the parent header.
  const perksActions = [];
  let available = "$10.25";
  let jarvisExpired = false;
  let jarvisPageLoads = 0;
  await context.route("https://jarvisai.to/**", route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/v1/auth/me") {
      if (jarvisExpired && route.request().headers().authorization === "Bearer JARVIS_FIXTURE") {
        return route.fulfill({ ...json({ code: "TOKEN_EXPIRED" }), status: 401 });
      }
      assert.equal(route.request().method(), "GET");
      return route.fulfill(json({ code: 0, data: { id: 407, balance: Number(available.slice(1)) } }));
    }
    if (pathname === "/api/v1/usage/stats") return route.fulfill(json({ code: 0, data: { total_actual_cost: 0 } }));
    if (pathname === "/custom/perks") {
      jarvisPageLoads++;
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: `
      <div id="app"><header><span>冻结金额</span><span>$50.00</span><span>可用余额</span><span>${available}</span></header>
        <iframe class="custom-embed-frame" src="/perks/?user_id=407"></iframe></div><script>localStorage.setItem('auth_token', '${jarvisExpired ? "JARVIS_RENEWED" : "JARVIS_FIXTURE"}')</script>` });
    }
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
  await chooseSite("jarvis");
  await waitUntil(async () => (await popup.locator("#detail-site-host").textContent()) === "jarvisai.to");
  await popup.locator("#tab-account").click();
  assert.equal(await popup.locator("#access-token").isVisible(), false);
  await popup.locator("#token-detect").click();
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "JARVIS_FIXTURE");
  await chooseSite("xingchi");
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "XINGCHI_RENEWED");
  await chooseSite("jarvis");
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "JARVIS_FIXTURE");
  assert.deepEqual(perksActions, []);
  assert.equal(await popup.locator('#site-manager-list input[data-site-id="jarvis"]').isChecked(), true);
  const tabsBeforeJarvisRefresh = await worker.evaluate(() => chrome.tabs.query({ url: "https://jarvisai.to/*" }));
  assert.equal(tabsBeforeJarvisRefresh.length, 0);
  await popup.locator("#tab-overview").click();
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator('.site-card[data-site-id="jarvis"] .site-card-balance').textContent()) === "$10.25");
  assert.equal((await state()).sites.jarvis.lastResult.viaToken, true);
  await waitUntil(async () => (await popup.locator('.site-card[data-site-id="jarvis"] .site-card-usage').textContent()) === "$0.00");
  assert.equal((await worker.evaluate(() => chrome.tabs.query({ url: "https://jarvisai.to/*" }))).length, 0);
  assert.deepEqual(perksActions, []);
  assert.deepEqual((await state()).sites.jarvis.completed, {});
  jarvisExpired = true;
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "JARVIS_RENEWED"
    && await popup.locator("#refresh-balance").isEnabled());
  const jarvisCredential = await worker.evaluate(async () => (await chrome.storage.local.get("accountToken:jarvis"))["accountToken:jarvis"]);
  assert.equal(jarvisCredential.token, "JARVIS_RENEWED");
  assert.equal(jarvisCredential.userId, "407");
  assert.deepEqual(perksActions, []);
  assert.deepEqual((await state()).sites.jarvis.completed, {});
  assert.doesNotMatch(JSON.stringify(await state()), /JARVIS_FIXTURE|JARVIS_RENEWED|detectedCredential/);
  const loadsAfterJarvisRenewal = jarvisPageLoads;
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await state()).sites.jarvis.lastResult.viaToken === true && !(await state()).running);
  assert.equal(jarvisPageLoads, loadsAfterJarvisRenewal);
  await popup.reload();
  await waitUntil(async () => (await popup.locator("#access-token").inputValue()) === "JARVIS_RENEWED");
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await popup.locator('.site-card[data-site-id="jarvis"] .site-card-reward').textContent()) === "+$15.50");
  assert.equal(await popup.locator('.site-card[data-site-id="jarvis"] .site-card-balance').textContent(), "$25.75");
  assert.equal((await state()).sites.jarvis.quotaRecords[0].reportedRewardQuota, 15.5 * 500_000);
  assert.equal((await state()).sites.jarvis.completed["407"], dayKey());
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await state()).sites.jarvis.lastResult.cached === true);
  assert.deepEqual(perksActions, ["/daily"]);
  assert.equal((await worker.evaluate(() => chrome.tabs.query({ url: "https://jarvisai.to/*" }))).length, 0);

  // Telegram may return only the check-in award, with the total in a later message.
  let platformBalance = 1234.56;
  let platformUsername = "keyruo_website_user";
  let platformEmail = "";
  await context.route(/^https:\/\/(?:www\.)?keyruo\.com\//, route => {
    const path = new URL(route.request().url()).pathname;
    assert.notEqual(path, "/dashboard");
    if (path === "/api/v1/auth/me") {
      assert.equal(route.request().method(), "GET");
      assert.equal(route.request().headers().authorization, "Bearer MOCK_KEYRUO");
      return route.fulfill(json({ code: 0, data: { id: 50, username: platformUsername, email: platformEmail, balance: platformBalance } }));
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
  await chooseSite("keyruo");
  await waitUntil(async () => (await popup.locator("#detail-site-name").textContent()).includes("KEY RUO"));
  assert.equal(await popup.locator("#detail-site-host").textContent(), "www.keyruo.com");
  await popup.locator('.site-card[data-site-id="keyruo"]').waitFor();
  assert.equal((await state()).sites.keyruo.history.length, 0);
  await waitUntil(() => popup.locator("#locale-select").isEnabled());
  await popup.locator("#site-manager-toggle").click();
  for (let index = 0; index < 6; index++) {
    await popup.locator('#site-manager-list button[data-site-id="keyruo"][data-direction="-1"]').click();
    await waitUntil(() => popup.locator("#locale-select").isEnabled());
  }
  assert.deepEqual(await popup.locator(".site-card").evaluateAll(cards => cards.map(card => card.dataset.siteId)), ["keyruo", "anyrouter"]);
  await popup.reload();
  await waitUntil(async () => await popup.locator(".site-card").first().getAttribute("data-site-id") === "keyruo");
  assert.equal((await state()).sites.keyruo.history.length, 0);
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#refresh-balance").isEnabled())
    && (await popup.locator('.site-card[data-site-id="keyruo"] .site-card-balance').textContent()) === "$1,234.56");
  assert.equal(await popup.locator("#status-title").textContent(), "等待本轮签到");
  assert.equal(await popup.locator('[data-site-id="keyruo"] .site-card-balance').textContent(), "$1,234.56");
  assert.equal((await state()).sites.keyruo.quotaRecords.length, 0);
  assert.equal((await state()).sites.keyruo.platformBalance.quota, 617_280_000);
  assert.equal(await popup.locator("#account").textContent(), platformUsername);
  platformBalance = 0;
  await chat.locator(".chat.active").evaluate((el, date) => {
    const reply = document.createElement("div");
    reply.className = "bubble";
    reply.dataset.date = date;
    reply.textContent = "今日已签到，当前积分：1,250";
    el.append(reply);
  }, dayKey());
  await popup.locator("#check-now").click();
  await waitUntil(async () => (await popup.locator('[data-site-id="keyruo"] .site-card-reward').textContent()) === "+300 积分");
  await waitUntil(() => popup.locator("#refresh-balance").isEnabled());
  assert.equal(await popup.locator("#account").textContent(), platformUsername);
  assert.notEqual((await state()).sites.keyruo.account.id, "50");
  await popup.reload();
  await waitUntil(async () => (await popup.locator("#account").textContent()) === platformUsername);
  platformUsername = "";
  platformEmail = "keyruo@example.com";
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#account").textContent()) === platformEmail
    && await popup.locator("#refresh-balance").isEnabled());
  platformEmail = "";
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => (await popup.locator("#account").textContent()) === "KEY RUO #50"
    && await popup.locator("#refresh-balance").isEnabled());
  await chat.locator("#reply").evaluate(el => el.remove());
  platformBalance = null;
  await popup.locator("#refresh-balance").click();
  await waitUntil(async () => await popup.locator("#refresh-balance").isEnabled());
  assert.equal(await popup.locator("#status-title").textContent(), "今日已签到");
  assert.equal(await popup.locator("#account").textContent(), "请登录 KEY RUO 官网");
  assert.equal((await worker.evaluate(() => chrome.tabs.query({ url: "https://*.keyruo.com/*" }))).length, 0);
  assert.equal(await chat.locator("button").getAttribute("data-clicked"), null);
  await chat.close();
  const keyRuoRecords = (await state()).sites.keyruo.quotaRecords;
  await setSiteEnabled("keyruo", false);
  await waitUntil(async () => (await popup.locator("#detail-site-host").textContent()).includes("anyrouter.top"));
  assert.equal(await popup.locator(".site-card").count(), 1);
  assert.equal(await popup.locator('.site-card[data-site-id="keyruo"]').count(), 0);
  assert.equal(await popup.locator('.site-card[data-selected="true"]').getAttribute("data-site-id"), "anyrouter");
  assert.deepEqual((await state()).sites.keyruo.quotaRecords, keyRuoRecords);

  const widths = [320, 380, 768, 1024, 1440];
  for (const locale of ["en", "zh-TW", "zh-CN"]) {
    await popup.locator("#locale-select").selectOption(locale);
    await waitUntil(async () => await popup.locator("html").getAttribute("lang") === locale && await popup.locator("#locale-select").isEnabled());
    for (const width of widths) {
      await popup.setViewportSize({ width, height: 900 });
      for (const tab of ["overview", "models", "account"]) {
        await popup.locator(`#tab-${tab}`).click();
        const layout = await popup.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: window.innerWidth }));
        assert.ok(layout.scroll <= layout.viewport, `Horizontal overflow in ${tab} at ${width}px (${locale})`);
      }
      await popup.locator("#tab-overview").click();
      await popup.locator("#site-manager-toggle").click();
      const managerLayout = await popup.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: window.innerWidth }));
      assert.ok(managerLayout.scroll <= managerLayout.viewport, `Manager overflow at ${width}px (${locale})`);
      if (width === 320) await popup.screenshot({ path: resolve(artifacts, `popup-site-manager-${locale}-320.png`), fullPage: true });
      await popup.locator("#site-manager-toggle").click();
    }
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ extensionLoaded: true, manualCheckin: true, duplicatePrevented: true,
    temporaryTabClosed: true, userTabRetained: true, expiredLoginHandled: true,
    settingsPersisted: true, threeLanguages: true, customSiteOrder: true, siteManagement: true, manualBatchOnly: true, verificationHandled: true,
    detailTabs: true, modelSummaryAndEditor: true, modelSearch: true, modelCopyWithSavedKey: true, keyRuoWebsiteHost: true, keyRuoWebsiteAccount: true,
    cardMetrics: true, localQuotaRecordsRetained: true, pendingCreditHandled: true, readonlyBalanceRefresh: true,
    preExistingWebsiteCheckinHandled: true, openMindsDailyClaim: true, jarvisDailyClaim: true, keyRuoPoints: true, keyboardTabStops: tabStops,
    widths, pageErrors: errors,
    screenshots: ["popup-empty.png", "popup-model-api.png", "popup-success.png", "popup-login.png", "popup-verification.png"] }, null, 2));
} finally {
  await context.close();
  rmSync(profile, { recursive: true, force: true });
}
