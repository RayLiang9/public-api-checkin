import {
  SITES, DEFAULT_SITE_ID, getSite, findSiteByUrl,
  STORAGE_KEY, CREDENTIALS_KEY, dayKey, normalizeSettings, normalizeState, syncTopLevelAliases,
  hasCompleted, pruneCompleted
} from "./core.js";
import { checkinInPage } from "./page-client.js";
import { readKeyRuoBalance, redeemKeyRuoCode } from "./keyruo-balance.js";
import { latestQuotaRecord, quotaEvidence, upsertQuotaRecord } from "./quota-ledger.js";
import {
  t, setLocale, localizeSiteName, formatResultMessage
} from "./i18n.js";

const usesEmbeddedClaim = site => ["openminds-claim", "jarvis-perks"].includes(site.protocol);

export function createWorker(api, dependencies = {}) {
  const now = dependencies.now ?? (() => Date.now());
  const sleep = dependencies.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  let writeQueue = Promise.resolve();
  let initialization;
  let activeTasks = new Map();
  let taskChain = Promise.resolve();

  async function readState() {
    await writeQueue.catch(() => {});
    const stored = await api.storage.local.get(STORAGE_KEY);
    const state = normalizeState(stored[STORAGE_KEY]);
    setLocale(state.settings.locale);
    return state;
  }

  async function readCredentialsMap() {
    await writeQueue.catch(() => {});
    const stored = await api.storage.local.get(CREDENTIALS_KEY);
    const raw = stored?.[CREDENTIALS_KEY];
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }

  async function saveSiteCredentials(siteId, payload) {
    await initialize();
    const site = getSite(siteId);
    if (!site.requiresCredentials) throw new Error(t("err.credentialsNotNeeded", {}));
    const username = typeof payload?.username === "string" ? payload.username.trim().slice(0, 120) : "";
    const password = typeof payload?.password === "string" ? payload.password.slice(0, 200) : "";
    if (!username || !password) throw new Error(t("err.credentialsIncomplete", {}));
    const write = writeQueue.then(async () => {
      const stored = await api.storage.local.get(CREDENTIALS_KEY);
      const map = stored?.[CREDENTIALS_KEY] && typeof stored[CREDENTIALS_KEY] === "object"
        ? { ...stored[CREDENTIALS_KEY] } : {};
      map[site.id] = { username, password, updatedAt: now() };
      await api.storage.local.set({ [CREDENTIALS_KEY]: map });
    });
    writeQueue = write.catch(() => {});
    await write;
    await updateState(current => {
      if (current.sites[site.id].lastResult?.status === "login_required") {
        current.sites[site.id].lastResult = null;
      }
    });
    const updated = await readState();
    await renderBadge(updated);
    return snapshot();
  }

  async function clearSiteCredentials(siteId) {
    await initialize();
    const site = getSite(siteId);
    const write = writeQueue.then(async () => {
      const stored = await api.storage.local.get(CREDENTIALS_KEY);
      const map = stored?.[CREDENTIALS_KEY] && typeof stored[CREDENTIALS_KEY] === "object"
        ? { ...stored[CREDENTIALS_KEY] } : {};
      delete map[site.id];
      await api.storage.local.set({ [CREDENTIALS_KEY]: map });
    });
    writeQueue = write.catch(() => {});
    await write;
    return snapshot();
  }

  function updateState(mutator) {
    const write = writeQueue.then(async () => {
      const stored = await api.storage.local.get(STORAGE_KEY);
      const state = normalizeState(stored[STORAGE_KEY]);
      mutator(state);
      syncTopLevelAliases(state);
      await api.storage.local.set({ [STORAGE_KEY]: state });
      return state;
    });
    writeQueue = write.catch(() => {});
    return write;
  }

  async function closeOwnedTab(tabId) {
    if (!Number.isInteger(tabId)) return;
    try {
      const tab = await api.tabs.get(tabId);
      // A temporary tab the user has opened or navigated to an unrelated site now belongs to the user.
      if (tab.active) return;
      const origin = new URL(tab.url).origin;
      if (findSiteByUrl(tab.url) || SITES.some(site => site.balanceOrigins?.includes(origin))) await api.tabs.remove(tabId);
    } catch { /* The tab or browser window may already have been closed. */ }
  }

  function summarizeSitesForBadge(state) {
    const timestamp = now();
    const enabledSites = SITES.filter(site => state.settings.siteEnabled[site.id]);
    if (!enabledSites.length) {
      return { text: "", color: "#1769e0", title: t("badge.paused", {}) };
    }
    let confirmedCount = 0;
    let pendingCount = 0;
    let activeCompletedCount = 0;
    const issues = [];

    for (const site of enabledSites) {
      const siteState = state.sites[site.id];
      const period = dayKey(timestamp, site.id);
      const completed = hasCompleted(state, siteState.account?.id, timestamp, site.id);
      const evidenceKind = completed ? quotaEvidence(latestQuotaRecord(siteState, siteState.account?.id, period)).kind : "unknown";
      const bad = siteState.lastResult?.day === period
        && !["success", "already", "ready", "disabled"].includes(siteState.lastResult.status);

      if (bad) {
        issues.push(t("badge.issueItem", {
          site: localizeSiteName(site),
          message: formatResultMessage(siteState.lastResult)
        }));
      } else if (completed) {
        activeCompletedCount++;
        if (evidenceKind === "increased" || evidenceKind === "confirmed") confirmedCount++;
        else pendingCount++;
      }
    }

    if (state.running) {
      const runningSite = state.running.siteId
        ? localizeSiteName(state.running.siteId)
        : t("badge.multiSite", {});
      return { text: "…", color: "#1769e0", title: t("badge.checking", { site: runningSite }) };
    }
    if (issues.length > 0) {
      return { text: "!", color: "#b45309", title: issues.slice(0, 2).join(" · ") };
    }
    if (activeCompletedCount === enabledSites.length) {
      if (pendingCount > 0) {
        return {
          text: "?",
          color: "#b45309",
          title: t("badge.submittedPending", {
            confirmed: confirmedCount,
            total: enabledSites.length,
            pending: pendingCount
          })
        };
      }
      return {
        text: "✓",
        color: "#15803d",
        title: enabledSites.length === 1
          ? t("badge.doneSingle", { site: localizeSiteName(enabledSites[0]) })
          : t("badge.doneAll", { total: enabledSites.length })
      };
    }
    if (confirmedCount > 0 || pendingCount > 0) {
      return {
        text: "",
        color: "#1769e0",
        title: t("badge.partialDone", { done: activeCompletedCount, total: enabledSites.length })
      };
    }
    return { text: "", color: "#1769e0", title: t("badge.ready", { total: enabledSites.length }) };
  }

  async function renderBadge(state) {
    setLocale(state.settings.locale);
    const summary = summarizeSitesForBadge(state);
    await Promise.allSettled([
      api.action.setBadgeText({ text: summary.text }),
      api.action.setBadgeBackgroundColor({ color: summary.color }),
      api.action.setTitle({ title: summary.title })
    ]);
  }

  async function initialize() {
    if (!initialization) {
      initialization = (async () => {
        const previous = await readState();
        if (previous.running) {
          await closeOwnedTab(previous.running.ownedTabId);
          await updateState(state => { state.running = null; });
        }
        const state = await updateState(() => {});
        await renderBadge(state);
      })().catch(error => { initialization = undefined; throw error; });
    }
    return initialization;
  }

  async function createTemporaryTab(site) {
    const tab = await api.tabs.create({ url: `${site.origin}${site.backgroundPath}`, active: false });
    if (!Number.isInteger(tab.id)) {
      throw new Error(t("err.createTabFailed", { site: localizeSiteName(site) }));
    }
    await updateState(state => { if (state.running) state.running.ownedTabId = tab.id; });
    return { id: tab.id, owned: true };
  }

  function matchesBotTab(tab, site) {
    if (!site.botUsername) return true;
    try {
      const hash = decodeURIComponent(new URL(tab.url).hash || "").toLowerCase();
      return hash.includes(`@${site.botUsername.toLowerCase()}`);
    } catch { return false; }
  }

  async function acquireTab(site) {
    // An existing embedded page may still show yesterday's status or the previous balance.
    if (usesEmbeddedClaim(site)) return createTemporaryTab(site);
    const appRoute = new RegExp(site.appRoutePattern);
    const authRoute = new RegExp(site.authRoutePattern);
    const allTabs = await api.tabs.query({ url: `${site.origin}/*` });
    const tabs = allTabs.filter(tab => {
      try { return new URL(tab.url).origin === site.origin && matchesBotTab(tab, site); } catch { return false; }
    });
    const pathOf = tab => { try { return new URL(tab.url).pathname; } catch { return ""; } };
    const usable = tab => Boolean(tab?.url && !authRoute.test(pathOf(tab)));
    const selected = tabs.find(tab => tab.active && appRoute.test(pathOf(tab)))
      ?? tabs.find(tab => appRoute.test(pathOf(tab)))
      ?? tabs.find(usable)
      ?? tabs[0];
    return Number.isInteger(selected?.id) ? { id: selected.id, owned: false } : createTemporaryTab(site);
  }

  async function executeInTab(site, tab, completed, options = {}) {
    // Normal page navigation lets the site run its own browser checks. Never solve a CAPTCHA.
    const dashboard = site.protocol === "keyruo-balance";
    const redeem = site.protocol === "keyruo-redeem";
    const maxAttempts = dashboard || redeem ? 12 : site.protocol === "telegram-bot-checkin" ? 45 : 30;
    const deadline = now() + maxAttempts * 1000;
    const siteName = localizeSiteName(site);
    let lastStatus;
    for (let attempt = 0; attempt < maxAttempts && now() <= deadline; attempt++) {
      let info;
      try { info = await api.tabs.get(tab.id); } catch {
        return {
          status: "network_error",
          message: t("res.tabClosed", { site: siteName }),
          messageKey: "res.tabClosed",
          messageParams: { siteId: site.id },
          retryable: true,
          day: dayKey(now(), site.id)
        };
      }
      const atSite = info.url?.startsWith(`${site.origin}/`) || info.url === site.origin;
      const navigatingToSite = info.pendingUrl?.startsWith(`${site.origin}/`) || info.pendingUrl === site.origin;
      if (info.status === "complete" && info.url && !atSite && !navigatingToSite) {
        return {
          status: "login_required",
          message: t("res.openSiteToLogin", { site: siteName }),
          messageKey: "res.openSiteToLogin",
          messageParams: { siteId: site.id },
          retryable: true,
          day: dayKey(now(), site.id)
        };
      }
      if (info.status === "complete" && atSite && !navigatingToSite) {
        try {
          const results = await api.scripting.executeScript({
            target: { tabId: tab.id },
            world: dashboard || usesEmbeddedClaim(site) ? "ISOLATED" : "MAIN",
            func: dashboard ? readKeyRuoBalance : redeem ? redeemKeyRuoCode : checkinInPage,
            args: dashboard ? [{ site }] : redeem ? [{ site, code: options.redeemCode }] : [{ site, operation: "checkin", completed, defaultUserLabel: t("res.defaultUser", { site: siteName }), ...options }]
          });
          const result = results?.find(entry => entry.frameId === 0)?.result ?? results?.[0]?.result;
          if (result?.status && result.status !== "page_loading") return result;
          if (site.protocol === "jarvis-perks" && !result?.status) break;
          lastStatus = result;
        } catch {
          // A lost result after the daily button was clicked must never cause a second submission.
          if (site.protocol === "jarvis-perks") break;
          // A normal redirect/reload can temporarily destroy the script's context.
          lastStatus = null;
        }
      }
      await sleep(1000);
    }
    const waitingPage = lastStatus?.messageKey === "res.pageLoading" || lastStatus?.message?.includes("正在等待");
    const key = waitingPage ? "res.verificationIncomplete" : "res.pageConnectFailed";
    return {
      status: "verification_required",
      message: t(key, { site: siteName }),
      messageKey: key,
      messageParams: { siteId: site.id },
      retryable: true,
      day: dayKey(now(), site.id)
    };
  }

  async function readPlatformBalance(site, previous) {
    // The website login and Telegram identity are independent. Never send bot records to the dashboard.
    const origins = [...site.balanceOrigins];
    const tabs = await api.tabs.query({ url: origins.map(origin => `${origin}/*`) });
    const recent = tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
    const preferred = recent?.url ? new URL(recent.url).origin : previous?.origin;
    if (origins.includes(preferred)) origins.sort((a, b) => Number(b === preferred) - Number(a === preferred));
    for (const origin of origins) {
      const dashboard = { id: site.id, name: site.name, origin, backgroundPath: "/dashboard", protocol: "keyruo-balance" };
      const tab = await createTemporaryTab(dashboard);
      try {
        const result = await executeInTab(dashboard, tab, undefined, { operation: "probe" });
        if (result.status === "ready" && Number.isSafeInteger(result.quota)) {
          return { status: "ready", origin, quota: result.quota, checkedAt: now() };
        }
        if (result.status !== "login_required") return { status: "unavailable", origin };
      } finally {
        await closeOwnedTab(tab.id);
      }
    }
    return { status: "login_required", origin: origins[0] };
  }

  async function redeemPlatformCode(site, code, previous) {
    const origins = [...site.balanceOrigins];
    const tabs = await api.tabs.query({ url: origins.map(origin => `${origin}/*`) });
    const recent = tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
    const preferred = recent?.url ? new URL(recent.url).origin : previous?.origin;
    if (origins.includes(preferred)) origins.sort((a, b) => Number(b === preferred) - Number(a === preferred));
    for (const origin of origins) {
      const redeemSite = { id: site.id, name: site.name, origin, backgroundPath: "/redeem", protocol: "keyruo-redeem" };
      const tab = await createTemporaryTab(redeemSite);
      try {
        const result = await executeInTab(redeemSite, tab, undefined, { redeemCode: code });
        if (result.status === "login_required" || result.status === "page_loading") continue;
        return result.status;
      } finally {
        await closeOwnedTab(tab.id);
      }
    }
    return "login_required";
  }

  function sanitizeMessageParams(params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) return null;
    const clean = {};
    for (const [key, val] of Object.entries(params)) {
      if (!/^[a-zA-Z0-9_]{1,32}$/.test(key)) continue;
      if (typeof val === "string") clean[key] = val.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80);
      else if (typeof val === "number" && Number.isFinite(val)) clean[key] = val;
    }
    return Object.keys(clean).length ? clean : null;
  }

  function isValidAccountId(site, value) {
    const str = String(value ?? "");
    return /^\d+$/.test(str);
  }

  function sanitizeResult(site, value) {
    const statuses = ["success", "already", "ready", "login_required", "verification_required", "network_error", "server_error", "disabled", "interface_changed", "failure", "account_changed"];
    const status = statuses.includes(value?.status) ? value.status : "interface_changed";
    const siteName = localizeSiteName(site);
    const account = value?.account && isValidAccountId(site, value.account.id) ? {
      id: String(value.account.id),
      username: String(value.account.username || t("res.defaultUser", { site: siteName })).slice(0, 80)
    } : null;
    const messageKey = typeof value?.messageKey === "string" && /^res\.[a-zA-Z0-9_]{1,60}$/.test(value.messageKey)
      ? value.messageKey : null;
    const messageParams = sanitizeMessageParams(value?.messageParams);
    const serverMessage = typeof value?.serverMessage === "string"
      ? value.serverMessage.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200) : null;
    const rawMessage = typeof value?.message === "string" ? value.message.slice(0, 240) : null;
    const message = formatResultMessage({
      siteId: site.id,
      messageKey,
      messageParams,
      serverMessage,
      message: rawMessage
    });
    return {
      siteId: site.id,
      status,
      message,
      ...(messageKey ? { messageKey } : {}),
      ...(messageParams ? { messageParams } : {}),
      ...(serverMessage ? { serverMessage } : {}),
      retryable: Boolean(value?.retryable),
      day: /^\d{4}-\d{2}-\d{2}$/.test(value?.day) ? value.day : dayKey(now(), site.id),
      attemptedUserId: isValidAccountId(site, value?.attemptedUserId) ? String(value.attemptedUserId) : null,
      hadSessionCookie: Boolean(value?.hadSessionCookie),
      account,
      balanceQuota: typeof value?.balanceQuota === "number" && Number.isFinite(value.balanceQuota) ? value.balanceQuota : null,
      balanceBeforeQuota: typeof value?.balanceBeforeQuota === "number" && Number.isFinite(value.balanceBeforeQuota) ? value.balanceBeforeQuota : null,
      usedBeforeQuota: typeof value?.usedBeforeQuota === "number" && Number.isFinite(value.usedBeforeQuota) ? value.usedBeforeQuota : null,
      usedQuota: typeof value?.usedQuota === "number" && Number.isFinite(value.usedQuota) ? value.usedQuota : null,
      balanceBeforeAt: Number.isFinite(value?.balanceBeforeAt) ? value.balanceBeforeAt : null,
      balanceCheckedAt: Number.isFinite(value?.balanceCheckedAt) ? value.balanceCheckedAt : now(),
      posted: Boolean(value?.posted),
      serverCheckedIn: Boolean(value?.serverCheckedIn),
      noBalanceFeed: Boolean(value?.noBalanceFeed),
      rewardQuota: typeof value?.rewardQuota === "number" && Number.isFinite(value.rewardQuota) ? value.rewardQuota : null,
      balanceFresh: Boolean(value?.balanceFresh),
      cached: Boolean(value?.cached),
      httpStatus: Number.isInteger(value?.httpStatus) ? value.httpStatus : null,
      timestamp: now(),
      reason: "manual"
    };
  }

  async function performSingleSiteCheckin(site, { operation = "checkin", force = false } = {}) {
    const state = await updateState(current => {
      current.running = { siteId: site.id, startedAt: now(), ownedTabId: null, operation };
    });
    await renderBadge(state);

    const initialSite = state.sites[site.id];
    // KEY RUO balance refreshes are always read-only and must only visit its website dashboard.
    const platformOnly = site.balanceOrigins && operation === "probe";
    const pageResult = platformOnly ? null
      : await runSitePage(site, state.sites[site.id].completed, { operation, force });
    const result = platformOnly ? null : sanitizeResult(site, pageResult);
    const redeemCode = site.id === "keyruo" && /^[A-Za-z0-9_-]{8,128}$/.test(pageResult?.redeemCode || "")
      ? pageResult.redeemCode : null;
    if (redeemCode && result && ["success", "already"].includes(result.status)) {
      const redeemStatus = await redeemPlatformCode(site, redeemCode, initialSite.platformBalance).catch(() => "failed");
      const messageKey = redeemStatus === "redeemed" ? "credit.keyruoRedeemSuccess"
        : redeemStatus === "already_redeemed" ? "credit.keyruoRedeemAlready"
          : redeemStatus === "login_required" ? "credit.keyruoRedeemNeedsLogin" : "credit.keyruoRedeemFailed";
      result.message = `${result.message} ${t(messageKey, {})}`;
    }
    // Jarvis updates the header balance only on a fresh page. Keep the receipt even if this read fails.
    if (site.protocol === "jarvis-perks" && result.status === "success" && result.posted && result.account) {
      const after = await runSitePage(site, {}, { operation: "probe" });
      if (after?.status === "ready" && after.account?.id === result.account.id && after.day === result.day
          && Number.isSafeInteger(after.balanceQuota) && after.balanceQuota >= 0) {
        result.balanceQuota = after.balanceQuota;
        result.balanceCheckedAt = now();
        result.balanceFresh = true;
      }
    }
    const platformBalance = site.balanceOrigins && (operation === "probe" || ["success", "already"].includes(result?.status))
      ? await readPlatformBalance(site, initialSite.platformBalance).catch(() => ({ status: "unavailable" }))
      : null;
    const updated = await updateState(current => {
      current.running = null;
      const targetSite = current.sites[site.id];
      if (platformBalance) targetSite.platformBalance = platformBalance;
      if (platformOnly) return;
      targetSite.lastResult = result;
      targetSite.completed = pruneCompleted(targetSite.completed, now(), site.id);
      if (result.account) targetSite.account = result.account;
      else if (result.status === "login_required") targetSite.account = null;
      targetSite.quotaRecords = upsertQuotaRecord(targetSite.quotaRecords, result, site.id);
      if (["success", "already"].includes(result.status) && result.account) {
        targetSite.completed[result.account.id] = result.day;
      }
      targetSite.history = [result, ...targetSite.history].slice(0, 100);
    });
    await renderBadge(updated);
  }

  async function runSitePage(site, completed, options) {
    let tab;
    try {
      const credentials = site.requiresCredentials ? (await readCredentialsMap())[site.id] : null;
      if (credentials?.username && credentials?.password) {
        options.credentials = { username: credentials.username, password: credentials.password };
      }
      tab = await acquireTab(site);
      const result = await executeInTab(site, tab, completed, options);
      if (result.status !== "verification_required" || tab.owned) return result;
      tab = await createTemporaryTab(site);
      return await executeInTab(site, tab, completed, options);
    } catch {
      return {
        status: "network_error",
        message: t("res.checkinIncompleteNetwork", { site: localizeSiteName(site) }),
        messageKey: "res.checkinIncompleteNetwork",
        messageParams: { siteId: site.id },
        retryable: true
      };
    } finally {
      if (tab?.owned) await closeOwnedTab(tab.id);
    }
  }

  async function performCheckin(options = {}) {
    await initialize();
    if (options.siteId) {
      const site = getSite(options.siteId);
      await performSingleSiteCheckin(site, options);
      return snapshot();
    }
    const current = await readState();
    const targets = current.settings.siteOrder.map(id => getSite(id)).filter(site => current.settings.siteEnabled[site.id]);
    for (const site of targets) {
      const siteState = (await readState()).sites[site.id];
      const period = dayKey(now(), site.id);
      const record = latestQuotaRecord(siteState, siteState.account?.id, period);
      const siteForce = options.force === true
        || Boolean(record && !["increased", "confirmed"].includes(quotaEvidence(record).kind));
      await performSingleSiteCheckin(site, { ...options, force: siteForce });
    }
    return snapshot();
  }

  function runCheckin(options = {}) {
    const key = options.siteId ? `site:${getSite(options.siteId).id}` : "all";
    if (activeTasks.has("all")) return activeTasks.get("all");
    if (activeTasks.has(key)) return activeTasks.get(key);
    const task = taskChain.then(() => performCheckin(options)).finally(() => {
      if (activeTasks.get(key) === task) activeTasks.delete(key);
    });
    taskChain = task.catch(() => {});
    activeTasks.set(key, task);
    return task;
  }

  async function snapshot() {
    await initialize();
    const state = await readState();
    const credsMap = await readCredentialsMap();
    const timestamp = now();
    const siteMeta = {};
    const enrichedSites = {};
    for (const site of SITES) {
      const siteState = state.sites[site.id];
      const period = dayKey(timestamp, site.id);
      const siteEnabled = state.settings.siteEnabled[site.id];
      const savedCred = credsMap[site.id];
      siteMeta[site.id] = site;
      enrichedSites[site.id] = {
        ...siteState,
        site,
        enabled: siteEnabled,
        today: period,
        credentials: site.requiresCredentials ? {
          configured: Boolean(savedCred?.username && savedCred?.password),
          username: typeof savedCred?.username === "string" ? savedCred.username : ""
        } : null
      };
    }
    const primary = enrichedSites[DEFAULT_SITE_ID];
    return {
      ...state,
      siteMeta,
      sites: enrichedSites,
      today: primary.today
    };
  }

  async function selectSite(siteId) {
    await initialize();
    const valid = getSite(siteId).id;
    await updateState(current => { current.selectedSiteId = valid; });
    return snapshot();
  }

  async function changeSettings(patch) {
    await initialize();
    const state = await updateState(current => {
      const mergedSiteEnabled = {
        ...current.settings.siteEnabled,
        ...(patch?.siteEnabled && typeof patch.siteEnabled === "object" ? patch.siteEnabled : {})
      };
      current.settings = normalizeSettings({ ...current.settings, ...patch, siteEnabled: mergedSiteEnabled });
    });
    await renderBadge(state);
    return snapshot();
  }

  async function openConsole(siteId) {
    const state = await readState();
    const site = getSite(siteId ?? state.selectedSiteId);
    const appRoute = new RegExp(site.appRoutePattern);
    const allTabs = await api.tabs.query({ url: `${site.origin}/*` });
    const tabs = allTabs.filter(tab => {
      try { return new URL(tab.url).origin === site.origin && matchesBotTab(tab, site); } catch { return false; }
    });
    const pathOf = tab => { try { return new URL(tab.url).pathname; } catch { return ""; } };
    const existing = tabs.find(tab => pathOf(tab).startsWith(site.checkinPath))
      ?? tabs.find(tab => appRoute.test(pathOf(tab)))
      ?? (usesEmbeddedClaim(site) ? undefined : tabs[0]);
    if (Number.isInteger(existing?.id)) {
      await api.tabs.update(existing.id, { active: true });
      if (Number.isInteger(existing.windowId)) await api.windows.update(existing.windowId, { focused: true });
    } else {
      await api.tabs.create({ url: `${site.origin}${site.checkinPath}`, active: true });
    }
    return { ok: true };
  }

  async function handleMessage(message, sender = {}) {
    if (!sender.url?.startsWith(api.runtime.getURL(""))) {
      throw new Error(t("err.unsupportedSender", {}));
    }
    switch (message?.type) {
      case "GET_STATE": return snapshot();
      case "SELECT_SITE": return selectSite(message.siteId);
      case "CHECK_NOW": return runCheckin({
        siteId: message.all === true ? undefined : message.siteId ?? (await readState()).selectedSiteId,
        force: message.force === true
      });
      case "REFRESH_BALANCE": return runCheckin({
        siteId: message.siteId ?? (await readState()).selectedSiteId,
        operation: "probe"
      });
      case "SET_SETTINGS": return changeSettings(message.settings);
      case "SAVE_CREDENTIALS": return saveSiteCredentials(message.siteId, message.credentials);
      case "CLEAR_CREDENTIALS": return clearSiteCredentials(message.siteId);
      case "OPEN_CONSOLE": return openConsole(message.siteId);
      default: {
        throw new Error(t("err.unsupportedAction", {}));
      }
    }
  }

  return { initialize, snapshot, selectSite, runCheckin, changeSettings, handleMessage };
}
