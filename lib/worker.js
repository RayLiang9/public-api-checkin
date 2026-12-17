import {
  SITES, DEFAULT_SITE_ID, getSite, findSiteByUrl,
  STORAGE_KEY, CREDENTIALS_KEY, dayKey, normalizeSettings, normalizeState, syncTopLevelAliases,
  hasCompleted, pruneCompleted
} from "./core.js";
import { checkinInPage } from "./page-client.js";
import { readKeyRuoBalance, redeemKeyRuoCode } from "./keyruo-balance.js";
import { latestQuotaRecord, quotaEvidence, upsertQuotaRecord } from "./quota-ledger.js";
import { fetchModelList, normalizeModelEndpoint, normalizeModelKey, testModelResponse } from "./model-api.js";
import { readModelApiAccount } from "./model-discovery.js";
import {
  t, setLocale, localizeSiteName, formatResultMessage
} from "./i18n.js";

const usesEmbeddedClaim = site => ["openminds-claim", "jarvis-perks"].includes(site.protocol);
const tokenKey = site => `accountToken:${site.id}`;
const tokenKeys = SITES.filter(site => site.tokenMode).map(tokenKey);
const probeKey = site => `credentialProbe:${site.id}`;
const probeKeys = SITES.map(probeKey);
const modelCredentialKey = site => `modelApiCredential:${site.id}`;
const modelCatalogKey = site => `modelApiCatalog:${site.id}`;
const modelCredentialKeys = SITES.map(modelCredentialKey);
const modelCatalogKeys = SITES.map(modelCatalogKey);

export function createWorker(api, dependencies = {}) {
  const now = dependencies.now ?? (() => Date.now());
  const sleep = dependencies.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  let writeQueue = Promise.resolve();
  let initialization;
  let activeTasks = new Map();
  let taskChain = Promise.resolve();
  const discoveredModelCredentials = new Map();
  const activeModelTests = new Map();

  // Keep secrets separate from the public state and restrict access to extension contexts.
  const credentialStorage = {
    async get(keys) {
      const result = {};
      for (const key of [keys].flat()) {
        const local = await api.storage.local.get(key);
        result[key] = local[key] ?? (await api.storage.session.get(key))[key];
        if (result[key] && !local[key]) await api.storage.local.set({ [key]: result[key] });
      }
      return result;
    },
    async set(value) { await api.storage.local.set(value); },
    async remove(key) {
      await api.storage.local.remove(key);
      await api.storage.session.remove(key);
    }
  };

  const tokenSite = site => site.tokenMode === "identity"
    ? { ...site, protocol: usesEmbeddedClaim(site) ? "sub2api-user-checkin" : "newapi" } : site;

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

  // Only call this from the worker. The site and destination come from the built-in list.
  async function runTokenApi(site, credential, options) {
    const direct = { ...credential, fetch: dependencies.fetch };
    if (site.tokenMode === "balance") {
      const origin = site.balanceOrigins[0];
      const result = await readKeyRuoBalance({ site: { origin }, identityOnly: options.identityOnly, extractCredential: options.extractCredential, includeUsage: options.includeUsage }, direct);
      return { ...result, origin, viaToken: true };
    }
    const result = await checkinInPage({ site: tokenSite(site), ...options, defaultUserLabel: t("res.defaultUser", { site: localizeSiteName(site) }) }, direct);
    // Keep translated messages only: some APIs echo request details on failure.
    delete result.serverMessage;
    delete result.message;
    if (result.account?.username?.includes(credential.token)) result.account.username = "";
    if (result.status === "login_required" && ["res.loginFirst", "res.sessionExpired", "res.verifyAccountFailed"].includes(result.messageKey)) {
      result.messageKey = "res.tokenRejected";
    }
    return { ...result, viaToken: true };
  }

  function canFallbackToWebsite(result) {
    return !result?.posted && result?.httpStatus !== 429
      && ["login_required", "network_error", "server_error", "interface_changed", "failure"].includes(result?.status);
  }

  // Only private worker storage receives tokens returned by authenticated page adapters.
  async function syncWebsiteCredential(siteId, result, expectedAccountId) {
    if (!result) return;
    const detected = result?.detectedCredential;
    delete result.detectedCredential;
    // Page adapters may override the protocol for an embedded site's balance read.
    // Always verify credentials against the original, built-in site's API.
    const site = SITES.find(item => item.id === siteId);
    if (!site?.tokenMode || detected?.kind !== "accessToken" || typeof detected.token !== "string"
        || !/^[\x21-\x7e]{1,8192}$/.test(detected.token) || /^sk-/i.test(detected.token)
        || !result.account?.id || result.status === "account_changed") return;
    const key = tokenKey(site);
    const previous = (await credentialStorage.get(key))[key];
    const accountId = String(result.account.id);
    if ((expectedAccountId && accountId !== expectedAccountId) || (previous?.userId && accountId !== previous.userId)
        || previous?.token === detected.token) return;
    const verified = await runTokenApi(site, { token: detected.token, userId: accountId }, { operation: "probe", identityOnly: true });
    if (verified.status !== "ready" || verified.account?.id !== accountId) return;
    await credentialStorage.set({ [key]: { token: detected.token, userId: accountId, updatedAt: now() },
      [probeKey(site)]: { accessToken: "valid", website: "bearer", checkedAt: now() } });
  }

  async function runWithWebsiteFallback(site, credential, completed, options) {
    const tokenResult = await runTokenApi(site, credential, options);
    if (!canFallbackToWebsite(tokenResult)) return tokenResult;
    const websiteResult = await readOrCheckSite(site, completed, { ...options, expectedAccountId: credential.userId });
    return { ...websiteResult, tokenFallback: true };
  }

  async function detectCredentials(siteId) {
    await initialize();
    const site = SITES.find(item => item.id === siteId);
    if (!site) throw new Error(t("err.unsupportedAction"));
    const key = tokenKey(site);
    const credential = site.tokenMode ? (await credentialStorage.get(key))[key] : null;
    const options = { operation: "probe", identityOnly: true, extractCredential: true, expectedAccountId: credential?.userId };
    const direct = credential && await runTokenApi(site, credential, options);
    let detectedCredential = direct?.status === "ready" ? { kind: "accessToken", token: credential.token } : null;
    const info = { accessToken: !site.tokenMode ? "unsupported" : !credential ? "missing" : direct.status === "ready" ? "valid" : "unavailable",
      website: "unchecked" };
    if (!direct || (direct.status !== "ready" && direct.status !== "account_changed" && direct.httpStatus !== 429)) {
      let web = site.tokenMode === "balance"
        ? await readPlatformBalance(site, (await readState()).sites[site.id].platformBalance, null, credential?.userId, true, true)
        : await runSitePage(tokenSite(site), {}, options);
      if (site.tokenMode === "identity" && web.status !== "ready") web = await runSitePage(site, {}, options);
      const detected = web?.detectedCredential;
      if (web.status === "ready" && site.tokenMode && detected?.kind === "accessToken" && typeof detected.token === "string"
          && /^[\x21-\x7e]{1,8192}$/.test(detected.token) && !/^sk-/i.test(detected.token)) {
        const verified = await runTokenApi(site, { token: detected.token }, { operation: "probe", identityOnly: true });
        if (verified.status === "ready" && verified.account?.id && (!web.account?.id || web.account.id === verified.account.id)) {
          await credentialStorage.set({ [key]: { token: detected.token, userId: verified.account.id, updatedAt: now() } });
          info.accessToken = "valid";
          info.autoDetected = true;
          detectedCredential = { kind: "accessToken", token: detected.token };
        }
      }
      info.website = web.status === "ready" ? (web.webBearer ? "bearer" : "signedIn")
        : web.status === "login_required" ? "login" : web.status === "account_changed" ? "mismatch"
        : web.status === "verification_required" ? "verification" : web.status === "network_error" ? "network" : "unknown";
    } else if (direct.status === "account_changed") info.accessToken = "mismatch";
    const probe = { accessToken: info.accessToken, website: info.website, checkedAt: now() };
    await credentialStorage.set({ [probeKey(site)]: probe });
    const state = await snapshot();
    return { ...state, ...(detectedCredential ? { detectedCredential } : {}) };
  }

  async function changeAccessToken(siteId, input, clear) {
    await initialize();
    const site = SITES.find(item => item.id === siteId);
    if (!site?.tokenMode) throw new Error(t("err.unsupportedAction"));
    const key = tokenKey(site);
    let verified;
    if (clear) {
      await credentialStorage.remove(key);
    } else {
      const token = typeof input === "string" ? input.trim().replace(/^Bearer +/i, "") : "";
      if (!/^[\x21-\x7e]{1,8192}$/.test(token) || /^sk-/i.test(token)) throw new Error(t("ui.tokenInvalid"));
      verified = await runTokenApi(site, { token }, { operation: "probe" });
      if (verified.status !== "ready" || !verified.account?.id) {
        if (site.tokenMode === "checkin" && canFallbackToWebsite(verified) && !(await credentialStorage.get(key))[key]) {
          const websiteResult = await runSitePage(site, {}, { operation: "probe" });
          if (websiteResult.status === "ready" && websiteResult.account?.id) {
            const fallback = sanitizeResult(site, { ...websiteResult, tokenFallback: true });
            await updateState(current => {
              current.sites[site.id].lastResult = fallback;
              current.sites[site.id].account = fallback.account;
            });
            await renderBadge(await readState());
            throw new Error(t("res.tokenFallbackUsed", { site: localizeSiteName(site) }));
          }
        }
        const message = verified.messageKey ? formatResultMessage(verified) : t("res.tokenRejected");
        const status = verified.httpStatus;
        throw new Error(Number.isInteger(status) && !message.includes(`HTTP ${status}`) ? `${message} (HTTP ${status})` : message);
      }
      await credentialStorage.set({ [key]: { token, userId: verified.account.id, updatedAt: now() } });
    }
    await credentialStorage.remove(probeKey(site));
    const state = await updateState(current => {
      const target = current.sites[site.id];
      if (site.tokenMode === "balance") {
        target.platformBalance = verified ? platformSummary(verified, verified.origin) : null;
      } else {
        target.lastResult = verified ? sanitizeResult(site, verified) : null;
        target.account = target.lastResult?.account ?? null;
      }
    });
    await renderBadge(state);
    return snapshot();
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

  function modelOriginPattern(endpoint) {
    const url = new URL(endpoint);
    return `${url.origin}/*`;
  }

  async function assertModelHostPermission(endpoint) {
    const pattern = modelOriginPattern(endpoint);
    if (api.permissions?.contains && !(await api.permissions.contains({ origins: [pattern] }))) {
      throw new Error("host_permission_required");
    }
  }

  async function getModelCredential(siteId) {
    const site = SITES.find(item => item.id === siteId);
    if (!site) throw new Error(t("err.unsupportedAction"));
    return (await credentialStorage.get(modelCredentialKey(site)))[modelCredentialKey(site)] ?? null;
  }

  async function queryModels(siteId, credential, timeoutMs = 15_000) {
    const saved = credential ?? await getModelCredential(siteId);
    if (!saved?.endpoint || !saved?.key) throw new Error("model_config_missing");
    const endpoint = normalizeModelEndpoint(saved.endpoint);
    await assertModelHostPermission(endpoint);
    const catalog = await fetchModelList(endpoint, saved.key, dependencies.fetch, timeoutMs);
    const site = SITES.find(item => item.id === siteId);
    await api.storage.local.set({ [modelCatalogKey(site)]: catalog });
    return catalog;
  }

  async function testConfiguredModel(siteId, model) {
    await initialize();
    const site = SITES.find(item => item.id === siteId);
    if (!site) throw new Error(t("err.unsupportedAction"));
    const saved = await getModelCredential(site.id);
    if (!saved?.endpoint || !saved?.key) throw new Error("model_config_missing");
    const catalog = (await api.storage.local.get(modelCatalogKey(site)))[modelCatalogKey(site)];
    if (!Array.isArray(catalog?.models) || !catalog.models.includes(model)) throw new Error("invalid_model");
    const endpoint = normalizeModelEndpoint(saved.endpoint);
    await assertModelHostPermission(endpoint);
    return testModelResponse(endpoint, saved.key, model, dependencies.fetch);
  }

  async function saveModelApi(siteId, payload) {
    await initialize();
    const site = SITES.find(item => item.id === siteId);
    if (!site) throw new Error(t("err.unsupportedAction"));
    const previous = await getModelCredential(site.id);
    const endpoint = normalizeModelEndpoint(payload?.endpoint);
    const key = typeof payload?.key === "string" && payload.key.trim()
      ? normalizeModelKey(payload.key) : previous?.key;
    if (!key) throw new Error("invalid_key");
    await assertModelHostPermission(endpoint);
    const catalog = await queryModels(site.id, { endpoint, key });
    await credentialStorage.set({ [modelCredentialKey(site)]: { endpoint, key, updatedAt: now() } });
    return { ...catalog, configured: true, endpoint };
  }

  async function clearModelApi(siteId) {
    await initialize();
    const site = SITES.find(item => item.id === siteId);
    if (!site) throw new Error(t("err.unsupportedAction"));
    await credentialStorage.remove(modelCredentialKey(site));
    discoveredModelCredentials.delete(site.id);
    await api.storage.local.remove(modelCatalogKey(site));
    return snapshot();
  }

  function scanModelApiPage() {
    const candidates = { keys: [], endpoints: [] };
    const keyName = /(?:api|model)[_-]?(?:key|secret)|(?:key|secret)[_-]?(?:api|model)/i;
    const endpointName = /(?:api|base|model).*?(?:url|endpoint|base)|(?:url|endpoint|base).*?(?:api|model)/i;
    const seenKeys = new Set();
    const seenEndpoints = new Set();
    const addValue = (name, value, depth = 0) => {
      if (depth > 4 || value == null) return;
      if (typeof value === "string") {
        if (keyName.test(name) && /^[\x21-\x7e]{8,4096}$/.test(value.trim()) && !/^(?:bearer\s)?(?:eyJ|access[_-]?token)/i.test(value.trim())) {
          const key = value.trim();
          if (!seenKeys.has(key)) { seenKeys.add(key); candidates.keys.push(key); }
        }
        if (endpointName.test(name)) {
          try {
            const url = new URL(value);
            if (url.origin === location.origin && !seenEndpoints.has(url.origin + url.pathname)) {
              seenEndpoints.add(url.origin + url.pathname);
              candidates.endpoints.push(url.origin + url.pathname);
            }
          } catch { /* Ignore non-URL values. */ }
        }
        try {
          if (/^[\[{]/.test(value.trim())) addValue(name, JSON.parse(value), depth + 1);
        } catch { /* Ignore ordinary strings. */ }
      } else if (Array.isArray(value)) {
        for (const item of value.slice(0, 40)) addValue(name, item, depth + 1);
      } else if (typeof value === "object") {
        for (const [childName, childValue] of Object.entries(value).slice(0, 80)) addValue(`${name}_${childName}`, childValue, depth + 1);
      }
    };
    for (const storage of [localStorage, sessionStorage]) {
      for (let index = 0; index < storage.length; index++) {
        const name = storage.key(index) || "";
        addValue(name, storage.getItem(name));
      }
    }
    for (const input of document.querySelectorAll("input, textarea")) {
      const name = [input.name, input.id, input.placeholder, input.getAttribute("aria-label")].filter(Boolean).join("_");
      if (keyName.test(name) || endpointName.test(name)) addValue(name, input.value);
    }
    for (const match of (document.body?.innerText ?? "").matchAll(/\bsk-[A-Za-z0-9_-]{12,}\b/g)) {
      if (!seenKeys.has(match[0])) { seenKeys.add(match[0]); candidates.keys.push(match[0]); }
    }
    for (const match of (document.body?.innerText ?? "").matchAll(/https?:\/\/[^\s"'<>]+/g)) {
      try {
        const url = new URL(match[0]);
        if (url.origin === location.origin && /\/v\d+(?:beta\d+)?(?:\/|$)/i.test(url.pathname)) {
          const endpoint = url.origin + url.pathname.replace(/\/+$/, "");
          if (!seenEndpoints.has(endpoint)) { seenEndpoints.add(endpoint); candidates.endpoints.push(endpoint); }
        }
      } catch { /* Ignore unrelated page text. */ }
    }
    for (const resource of performance.getEntriesByType("resource")) {
      try {
        const url = new URL(resource.name);
        if (url.origin !== location.origin || !/\/v\d+(?:beta\d+)?\/(?:models|chat\/completions|completions)(?:\/|$)/i.test(url.pathname)) continue;
        const path = url.pathname.replace(/\/(?:models|chat\/completions|completions)\/?$/i, "");
        const endpoint = url.origin + path;
        if (!seenEndpoints.has(endpoint)) { seenEndpoints.add(endpoint); candidates.endpoints.push(endpoint); }
      } catch { /* Ignore invalid resource URLs. */ }
    }
    if (!seenEndpoints.has(`${location.origin}/v1`)) candidates.endpoints.push(`${location.origin}/v1`);
    return { keys: candidates.keys.slice(0, 12), endpoints: candidates.endpoints.slice(0, 12) };
  }

  async function useDiscoveredModelApi(site, candidate, endpoints) {
    const origins = site.balanceOrigins?.length ? site.balanceOrigins : [site.origin];
    // Advertised external API domains need an explicit user save/permission gesture.
    if (endpoints[0] && !origins.includes(new URL(endpoints[0]).origin)) {
      return { endpoint: endpoints[0], key: candidate.key, detected: true, configured: false };
    }
    for (const endpoint of endpoints.filter(value => origins.includes(new URL(value).origin)).slice(0, 4)) {
      try {
        const catalog = await queryModels(site.id, { endpoint, key: candidate.key }, 5_000);
        await credentialStorage.set({ [modelCredentialKey(site)]: { endpoint: catalog.endpoint, key: candidate.key, updatedAt: now() } });
        discoveredModelCredentials.delete(site.id);
        // This secret goes only to the authenticated popup response, never a snapshot.
        return { ...catalog, key: candidate.key, configured: true, detected: true };
      } catch { /* Try another same-site endpoint, not another user's key. */ }
    }
    return { endpoint: endpoints[0], key: candidate.key, detected: true, configured: false };
  }

  async function discoverModelApi(siteId, choiceId) {
    await initialize();
    const site = SITES.find(item => item.id === siteId);
    if (!site) throw new Error(t("err.unsupportedAction"));
    if (choiceId) {
      const pending = discoveredModelCredentials.get(site.id);
      const candidate = pending?.choices.find(item => item.id === choiceId);
      if (!candidate || now() - pending.createdAt > 5 * 60_000) throw new Error("model_discovery_expired");
      return useDiscoveredModelApi(site, candidate, pending.endpoints);
    }
    discoveredModelCredentials.delete(site.id);
    const origins = site.balanceOrigins?.length ? site.balanceOrigins : [site.origin];
    const credential = (await credentialStorage.get(tokenKey(site)))[tokenKey(site)];
    const options = { origin: origins[0], protocol: site.tokenMode === "balance" ? "sub2api" : tokenSite(site).protocol, expectedUserId: credential?.userId };
    let account;
    // Account access tokens can read the key inventory without opening a website.
    if (credential?.token) {
      try { account = await readModelApiAccount(options, { ...credential, fetch: dependencies.fetch }); }
      catch { /* Retry through the browser's existing session. */ }
    }
    let tab;
    let found;
    if (!account?.keys?.length) try {
      const tabs = await api.tabs.query({ url: origins.map(origin => `${origin}/*`) });
      tab = tabs.find(item => item.active) ?? tabs[0];
      if (!Number.isInteger(tab?.id)) throw new Error("model_site_tab_required");
      let pageReady = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        const current = await api.tabs.get(tab.id);
        if (!origins.some(origin => current.url?.startsWith(`${origin}/`) || current.url === origin)) throw new Error("model_site_tab_required");
        if (current.status === "complete") { pageReady = true; break; }
        await sleep(500);
      }
      if (!pageReady) throw new Error("model_site_tab_required");
      const current = await api.tabs.get(tab.id);
      const pageOptions = { ...options, origin: new URL(current.url).origin };
      try {
        const results = await api.scripting.executeScript({ target: { tabId: tab.id }, world: "ISOLATED", func: readModelApiAccount, args: [pageOptions] });
        const result = results?.find(entry => entry.frameId === 0)?.result;
        if (result?.keys?.length) account = result;
      } catch { /* Custom deployments may only expose configuration in the page. */ }
      const results = await api.scripting.executeScript({ target: { tabId: tab.id }, world: "ISOLATED", func: scanModelApiPage });
      found = results?.find(entry => entry.frameId === 0)?.result;
    } catch {
      throw new Error("model_site_tab_required");
    } finally { /* Existing tabs belong to the user and stay open. */ }
    const rawKeys = account?.keys?.length ? account.keys : (found?.keys ?? []).map(key => ({ key }));
    const saved = await getModelCredential(site.id);
    if (saved?.key) rawKeys.unshift({ key: saved.key, name: "Saved model API key" });
    const seenKeys = new Set();
    const choices = rawKeys.filter(item => {
      try { normalizeModelKey(item.key); } catch { return false; }
      if (seenKeys.has(item.key)) return false;
      seenKeys.add(item.key);
      return true;
    }).map((item, index) => ({ ...item, id: crypto.randomUUID(), name: item.name || `#${index + 1}` }));
    if (!choices.length) throw new Error("model_key_not_found");
    const endpoints = [...new Set([saved?.endpoint, ...(account?.endpoints ?? []), ...(found?.endpoints ?? []), `${origins[0]}/v1`].filter(Boolean).flatMap(value => {
      try { return [normalizeModelEndpoint(value)]; } catch { return []; }
    }))];
    if (choices.length === 1) return useDiscoveredModelApi(site, choices[0], endpoints);
    discoveredModelCredentials.set(site.id, { choices, endpoints, createdAt: now() });
    return { choices: choices.map(({ id, name }) => ({ id, name })), endpoint: endpoints[0] };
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
        await api.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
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
            args: dashboard ? [{ site, identityOnly: options.identityOnly === true, extractCredential: options.extractCredential === true, includeUsage: options.includeUsage === true }] : redeem ? [{ site, code: options.redeemCode }] : [{ site, operation: "checkin", completed, defaultUserLabel: t("res.defaultUser", { site: siteName }), ...options }]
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

  function platformSummary(result, origin) {
    const mode = result.viaToken ? { viaToken: true } : {};
    if (result.status === "ready" && Number.isSafeInteger(result.quota)) {
      const account = result.account ? {
        id: String(result.account.id),
        username: typeof result.account.username === "string" ? result.account.username.slice(0, 80) : ""
      } : null;
      return { status: "ready", origin, quota: result.quota, account, checkedAt: now(), dailyUsage: sanitizeUsage(result.dailyUsage), ...mode };
    }
    const status = ["login_required", "account_changed"].includes(result.status) ? result.status : "unavailable";
    return { status, origin, ...mode };
  }

  async function readPlatformBalance(site, previous, credential, expectedAccountId = credential?.userId, identityOnly = false, extractCredential = false) {
    if (credential) {
      const result = await runTokenApi(site, credential, { operation: "probe", includeUsage: true });
      if (!["login_required", "unavailable"].includes(result.status)) return platformSummary(result, result.origin);
    }
    // The website login and Telegram identity are independent.
    const origins = [...site.balanceOrigins];
    const tabs = await api.tabs.query({ url: origins.map(origin => `${origin}/*`) });
    const recent = tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
    const preferred = recent?.url ? new URL(recent.url).origin : previous?.origin;
    if (origins.includes(preferred)) origins.sort((a, b) => Number(b === preferred) - Number(a === preferred));
    for (const origin of origins) {
      const balancePage = { id: site.id, name: site.name, origin, backgroundPath: "/", protocol: "keyruo-balance" };
      const tab = await createTemporaryTab(balancePage);
      try {
        const result = await executeInTab(balancePage, tab, undefined, { operation: "probe", identityOnly, extractCredential: extractCredential || !identityOnly, includeUsage: !identityOnly });
        if (result.status === "ready" && expectedAccountId && result.account?.id !== expectedAccountId) {
          return { status: "account_changed", origin, tokenFallback: Boolean(credential) };
        }
        if (identityOnly && result.status !== "login_required") return {
          status: result.status, webBearer: result.status === "ready",
          ...(result.account ? { account: result.account } : {}),
          ...(result.detectedCredential ? { detectedCredential: result.detectedCredential } : {})
        };
        if (!identityOnly) await syncWebsiteCredential(site.id, result, expectedAccountId).catch(() => {});
        if (result.status !== "login_required") return { ...platformSummary(result, origin),
          ...(credential ? { tokenFallback: true } : {}), ...(result.status === "ready" ? { webBearer: true } : {}) };
      } finally {
        await closeOwnedTab(tab.id);
      }
    }
    return { status: "login_required", origin: origins[0], ...(credential ? { tokenFallback: true } : {}) };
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

  function sanitizeUsage(value) {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value.day) || !Number.isFinite(value.checkedAt)) return null;
    return { day: value.day, checkedAt: value.checkedAt,
      quota: Number.isSafeInteger(value.quota) && value.quota >= 0 ? value.quota : null };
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
      ...(value?.viaToken ? { viaToken: true } : {}),
      ...(value?.tokenFallback ? { tokenFallback: true } : {}),
      ...(messageKey ? { messageKey } : {}),
      ...(messageParams ? { messageParams } : {}),
      ...(serverMessage ? { serverMessage } : {}),
      retryable: Boolean(value?.retryable),
      day: /^\d{4}-\d{2}-\d{2}$/.test(value?.day) ? value.day : dayKey(now(), site.id),
      attemptedUserId: isValidAccountId(site, value?.attemptedUserId) ? String(value.attemptedUserId) : null,
      hadSessionCookie: Boolean(value?.hadSessionCookie),
      account,
      dailyUsage: sanitizeUsage(value?.dailyUsage),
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
    const key = tokenKey(site);
    let credential = site.tokenMode ? (await credentialStorage.get(key))[key] : null;
    if (site.tokenMode && !credential) {
      // Discover credentials as part of first use; detection never submits a check-in.
      await (dependencies.detectCredentials ?? detectCredentials)(site.id);
      credential = (await credentialStorage.get(key))[key];
    }
    const state = await updateState(current => {
      current.running = { siteId: site.id, startedAt: now(), ownedTabId: null, operation };
    });
    await renderBadge(state);

    const initialSite = state.sites[site.id];
    // A KEY RUO website token never authorizes Telegram or redemption.
    const platformOnly = site.balanceOrigins && operation === "probe";
    const pageResult = platformOnly ? null
      : credential && (site.tokenMode === "checkin" || operation === "probe") ? await runWithWebsiteFallback(site, credential, initialSite.completed, { operation, force, includeUsage: operation === "probe", completed: initialSite.completed })
      : await readOrCheckSite(site, state.sites[site.id].completed, { operation, force, includeUsage: operation === "probe" });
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
    // Claim receipts can precede the rendered balance update. Prefer the account API for verification.
    if ((site.protocol === "jarvis-perks" || site.protocol === "openminds-claim" && credential)
        && result.status === "success" && result.posted && result.account) {
      const after = credential
        ? await runWithWebsiteFallback(site, credential, {}, { operation: "probe", expectedAccountId: result.account.id })
        : await runSitePage(site, {}, { operation: "probe", expectedAccountId: result.account.id });
      if (after?.status === "ready" && after.account?.id === result.account.id && (!after.day || after.day === result.day)
          && Number.isSafeInteger(after.balanceQuota) && after.balanceQuota >= 0) {
        result.balanceQuota = after.balanceQuota;
        result.balanceCheckedAt = now();
        result.balanceFresh = true;
      }
    }
    const platformBalance = site.balanceOrigins && (operation === "probe" || ["success", "already"].includes(result?.status))
      ? await readPlatformBalance(site, initialSite.platformBalance, credential).catch(() => ({ status: "unavailable" }))
      : null;
    const updated = await updateState(current => {
      current.running = null;
      const targetSite = current.sites[site.id];
      if (platformBalance) targetSite.platformBalance = platformBalance;
      if (platformOnly) return;
      if (operation === "probe" || targetSite.account?.id !== result.account?.id) targetSite.dailyUsage = result.account && result.dailyUsage
        ? { ...result.dailyUsage, accountId: result.account.id } : null;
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

  async function readOrCheckSite(site, completed, options) {
    if (options.operation === "probe" && usesEmbeddedClaim(site)) {
      const result = await runSitePage(tokenSite(site), completed, options);
      if (result.status === "ready" || !canFallbackToWebsite(result)) return result;
      return runSitePage(site, completed, { ...options, expectedAccountId: result.account?.id ?? options.expectedAccountId });
    }
    return runSitePage(site, completed, options);
  }

  async function runSitePage(site, completed, options) {
    let tab;
    try {
      const credentials = site.requiresCredentials && options.operation !== "probe" ? (await readCredentialsMap())[site.id] : null;
      if (credentials?.username && credentials?.password) {
        options.credentials = { username: credentials.username, password: credentials.password };
      }
      tab = await acquireTab(site);
      const pageOptions = { ...options, extractCredential: true };
      let result = await executeInTab(site, tab, completed, pageOptions);
      if (result.status === "verification_required" && !tab.owned) {
        tab = await createTemporaryTab(site);
        result = await executeInTab(site, tab, completed, pageOptions);
      }
      if (!options.identityOnly) await syncWebsiteCredential(site.id, result, options.expectedAccountId).catch(() => {});
      return result;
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

  function enqueue(action) {
    const task = taskChain.then(action);
    taskChain = task.catch(() => {});
    return task;
  }

  function runCheckin(options = {}) {
    const key = `${options.operation || "checkin"}:${options.siteId ? getSite(options.siteId).id : "all"}`;
    const allKey = `${options.operation || "checkin"}:all`;
    if (activeTasks.has(allKey)) return activeTasks.get(allKey);
    if (activeTasks.has(key)) return activeTasks.get(key);
    const task = enqueue(() => performCheckin(options)).finally(() => {
      if (activeTasks.get(key) === task) activeTasks.delete(key);
    });
    activeTasks.set(key, task);
    return task;
  }

  async function snapshot() {
    await initialize();
    const state = await readState();
    const credsMap = await readCredentialsMap();
    const tokens = await credentialStorage.get([...tokenKeys, ...probeKeys]);
    const modelCredentials = await credentialStorage.get(modelCredentialKeys);
    const modelCatalogs = await api.storage.local.get(modelCatalogKeys);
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
        tokenUserId: tokens[tokenKey(site)]?.userId ?? null,
        tokenUpdatedAt: tokens[tokenKey(site)]?.updatedAt ?? null,
        credentialProbe: tokens[probeKey(site)] ?? null,
        credentials: site.requiresCredentials ? {
          configured: Boolean(savedCred?.username && savedCred?.password),
          username: typeof savedCred?.username === "string" ? savedCred.username : ""
        } : null,
        modelApi: {
          configured: Boolean(modelCredentials[modelCredentialKey(site)]?.endpoint && modelCredentials[modelCredentialKey(site)]?.key),
          endpoint: modelCredentials[modelCredentialKey(site)]?.endpoint ?? "",
          updatedAt: modelCredentials[modelCredentialKey(site)]?.updatedAt ?? null,
          catalog: modelCatalogs[modelCatalogKey(site)] ?? null
        }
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
      case "GET_MODELS": {
        if (sender.url !== api.runtime.getURL("popup/popup.html")) throw new Error(t("err.unsupportedSender"));
        return queryModels(message.siteId);
      }
      case "TEST_MODEL": {
        if (sender.url !== api.runtime.getURL("popup/popup.html")) throw new Error(t("err.unsupportedSender"));
        const key = JSON.stringify([message.siteId, message.model]);
        if (activeModelTests.has(key)) return activeModelTests.get(key);
        const task = testConfiguredModel(message.siteId, message.model).finally(() => activeModelTests.delete(key));
        activeModelTests.set(key, task);
        return task;
      }
      case "SAVE_MODEL_API": {
        if (sender.url !== api.runtime.getURL("popup/popup.html")) throw new Error(t("err.unsupportedSender"));
        return saveModelApi(message.siteId, message.config);
      }
      case "GET_MODEL_API_KEY": {
        if (sender.url !== api.runtime.getURL("popup/popup.html")) throw new Error(t("err.unsupportedSender"));
        await initialize();
        const saved = await getModelCredential(message.siteId);
        return { key: saved?.key ?? "" };
      }
      case "CLEAR_MODEL_API": {
        if (sender.url !== api.runtime.getURL("popup/popup.html")) throw new Error(t("err.unsupportedSender"));
        return clearModelApi(message.siteId);
      }
      case "DISCOVER_MODEL_API": {
        if (sender.url !== api.runtime.getURL("popup/popup.html")) throw new Error(t("err.unsupportedSender"));
        return enqueue(() => discoverModelApi(message.siteId, message.choiceId));
      }
      case "GET_STATE": return snapshot();
      case "GET_ACCESS_TOKEN": {
        if (sender.url !== api.runtime.getURL("popup/popup.html")) throw new Error(t("err.unsupportedSender"));
        await initialize();
        const site = SITES.find(item => item.id === message.siteId);
        if (!site?.tokenMode) throw new Error(t("err.unsupportedAction"));
        const saved = (await credentialStorage.get(tokenKey(site)))[tokenKey(site)];
        return { token: saved?.token ?? "" };
      }
      case "SELECT_SITE": return selectSite(message.siteId);
      case "CHECK_NOW": return runCheckin({
        siteId: message.all === true ? undefined : message.siteId ?? (await readState()).selectedSiteId,
        force: message.force === true
      });
      case "REFRESH_BALANCE": return runCheckin({
        siteId: message.all === true ? undefined : message.siteId ?? (await readState()).selectedSiteId,
        operation: "probe"
      });
      case "SET_SETTINGS": return changeSettings(message.settings);
      case "DETECT_CREDENTIALS": return enqueue(() => detectCredentials(message.siteId));
      case "SAVE_ACCESS_TOKEN": return enqueue(() => changeAccessToken(message.siteId, message.token, false));
      case "CLEAR_ACCESS_TOKEN": return enqueue(() => changeAccessToken(message.siteId, null, true));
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
