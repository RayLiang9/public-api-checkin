import { SITES, DEFAULT_SITE_ID, STORAGE_KEY, normalizeSettings, formatTime, formatQuota, formatQuotaChange, dayKey } from "../lib/core.js";
import { latestQuotaRecord } from "../lib/quota-ledger.js";
import {
  t, setLocale, localizeSiteName, localizeSiteScheduleNote, formatResultMessage
} from "../lib/i18n.js";
import { describeCredit, describeCheckinReward } from "./quota-view.js";
import { normalizeModelEndpoint } from "../lib/model-api.js";

const $ = id => document.getElementById(id);

let currentState;
let requesting = false;
let requestingAll = false;
let saving = false;
let refreshingBalance = false;
let refreshingAll = false;
let editingCredSiteId = null;
let modelBusy = false;
let modelTestModel = null;
const modelTestResults = new Map();
let detailTab = "overview";
let detailSiteId = null;
let editingModel = false;

function showDetailTab(name, focus = false) {
  detailTab = name;
  for (const tab of document.querySelectorAll("[data-tab]")) {
    const selected = tab.dataset.tab === name;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    $(tab.getAttribute("aria-controls")).hidden = !selected;
    if (selected && focus) tab.focus();
  }
}

document.querySelectorAll("[data-tab]").forEach(tab => {
  tab.addEventListener("click", () => showDetailTab(tab.dataset.tab));
  tab.addEventListener("keydown", event => {
    const names = ["overview", "models", "account"];
    const index = names.indexOf(detailTab);
    const next = { ArrowRight: (index + 1) % 3, ArrowLeft: (index + 2) % 3, Home: 0, End: 2 }[event.key];
    if (next == null) return;
    event.preventDefault();
    showDetailTab(names[next], true);
  });
});
$("account-help").addEventListener("click", () => showDetailTab("account", true));

function statusLabel(status) {
  return t(`status.${status}`);
}

function applyLabels() {
  document.title = t("ui.pageTitle");

  for (const el of document.querySelectorAll("[data-i18n]")) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of document.querySelectorAll("[data-i18n-aria-label]")) {
    el.setAttribute("aria-label", t(el.dataset.i18nAriaLabel));
  }
  for (const el of document.querySelectorAll("[data-i18n-title]")) {
    el.title = t(el.dataset.i18nTitle);
  }
  for (const el of document.querySelectorAll("[data-i18n-placeholder]")) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
}

async function send(type, extra = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...extra });
  if (!response?.ok) throw new Error(response?.error || t("ui.connectFailed"));
  return response.value;
}

function feedback(message, error = false) {
  $("feedback").textContent = message;
  $("feedback").dataset.error = String(error);
  $("feedback").hidden = !message;
}

function evaluateSiteStatus(siteState, globalRunning) {
  const result = siteState.lastResult;
  const complete = Boolean(siteState.account?.id && siteState.completed?.[siteState.account.id] === siteState.today);
  const record = latestQuotaRecord(siteState, siteState.account?.id, siteState.today);
  const currency = siteState.site?.currency || "USD";
  const credit = describeCredit(record, currency);
  const reward = describeCheckinReward(record, currency);
  const verified = credit.kind === "increased" || credit.kind === "confirmed";
  const isSiteRunning = Boolean(globalRunning && (!globalRunning.siteId || globalRunning.siteId === siteState.site.id));
  const resultToday = result?.day === siteState.today;
  const warning = resultToday && result && !["success", "already", "ready"].includes(result.status);
  const included = siteState.enabled;

  const mark = isSiteRunning ? "↻" : warning ? "!" : verified || complete ? "✓" : "·";
  const tone = isSiteRunning ? "running" : warning ? "warning" : verified || complete ? "success" : "neutral";
  const shortLabel = isSiteRunning ? t("ui.shortChecking")
    : warning ? (result.status === "login_required"
      ? t("ui.shortLoginNeeded")
      : result.status === "verification_required"
        ? t("ui.shortVerifyNeeded")
        : t("ui.shortIssue"))
    : complete ? t("ui.shortDone")
    : verified ? t("ui.shortDone")
    : t("ui.shortWaiting");
  const latestBalance = result?.account?.id && result.account.id === siteState.account?.id
    ? result.balanceQuota : null;
  const balance = latestBalance ?? record?.afterQuota;
  const platform = siteState.platformBalance;
  const balanceText = platform?.status === "ready" ? formatQuota(platform.quota)
    : balance != null ? formatQuota(balance, currency)
    : siteState.site.id !== "jarvis" && record?.reportedRewardQuota != null ? formatQuotaChange(record.reportedRewardQuota, currency)
    : siteState.account?.username ? siteState.account.username
    : t("ui.notConnected");
  const usage = siteState.site.balanceOrigins ? platform?.dailyUsage : siteState.dailyUsage;
  const currentUsage = usage?.day === dayKey() && (siteState.site.balanceOrigins
    ? platform.status === "ready" : usage.accountId === siteState.account?.id);
  const usageText = formatQuota(currentUsage ? usage.quota : null, siteState.site.balanceOrigins ? "USD" : currency);
  const usageTitle = t("ui.todayUsageHint") + (currentUsage && usage.checkedAt
    ? ` · ${t("ui.checkedAt", { time: formatTime(usage.checkedAt, true) })}` : "");

  return { result, complete, record, credit, reward, verified, isSiteRunning, warning, included, mark, tone, shortLabel, balanceText, usageText, usageTitle };
}

async function selectSite(siteId) {
  if (!siteId || currentState?.selectedSiteId === siteId) return;
  feedback("");
  try {
    render(await send("SELECT_SITE", { siteId }));
  } catch (error) {
    if (currentState) render(currentState);
    feedback(error.message, true);
  }
}

function showSiteManager(open) {
  $("site-manager-panel").hidden = !open;
  $("site-manager-toggle").setAttribute("aria-expanded", String(open));
  $("empty-sites").hidden = open || SITES.some(site => currentState?.sites[site.id].enabled);
}
$("site-manager-toggle").addEventListener("click", () => showSiteManager($("site-manager-panel").hidden));
$("open-site-manager").addEventListener("click", () => {
  showSiteManager(true);
  $("site-manager-list").querySelector("input:not(:disabled)")?.focus();
});
$("site-manager-panel").addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  showSiteManager(false);
  $("site-manager-toggle").focus();
});

function renderSiteGrid(state) {
  const grid = $("site-grid");
  grid.replaceChildren();
  const selectedId = state.selectedSiteId || DEFAULT_SITE_ID;
  const orderedSites = normalizeSettings(state.settings).siteOrder.map(id => state.sites[id].site);
  const enabledCount = orderedSites.filter(site => state.sites[site.id].enabled).length;
  $("empty-sites").hidden = enabledCount > 0 || !$("site-manager-panel").hidden;
  $("site-details").hidden = !enabledCount;
  let doneCount = 0;

  for (const site of orderedSites) {
    const siteState = state.sites[site.id];
    if (!siteState.enabled) continue;
    const info = evaluateSiteStatus(siteState, state.running);
    if (info.complete) doneCount++;

    const button = document.createElement("button");
    button.type = "button";
    button.className = "site-card";
    button.role = "tab";
    button.dataset.siteId = site.id;
    button.dataset.selected = String(site.id === selectedId);
    button.setAttribute("aria-selected", String(site.id === selectedId));
    button.setAttribute("aria-label", `${localizeSiteName(site)} · ${info.shortLabel} · ${t("ui.cardBalance")} ${info.balanceText} · ${t("ui.todayCheckinReward")} ${info.reward.text} · ${t("ui.todayUsage")} ${info.usageText}`);
    button.title = info.shortLabel;

    const head = document.createElement("div");
    head.className = "site-card-head";
    const dot = document.createElement("span");
    dot.className = "site-dot";
    dot.dataset.tone = info.tone;
    dot.textContent = info.mark;
    dot.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "site-name";
    name.textContent = localizeSiteName(site);
    head.append(dot, name);
    if (site.resetHour === 12) {
      const tag = document.createElement("span");
      tag.className = "site-tag";
      tag.textContent = "12:00";
      tag.title = t("ui.tagResetNoonTitle");
      head.append(tag);
    } else if (site.requiresCredentials) {
      const tag = document.createElement("span");
      tag.className = "site-tag";
      tag.textContent = t("ui.tagRelogin");
      tag.title = t("ui.tagReloginTitle");
      head.append(tag);
    } else if (site.protocol === "telegram-bot-checkin") {
      const tag = document.createElement("span");
      tag.className = "site-tag";
      tag.textContent = t("ui.tagTelegram");
      tag.title = t("ui.tagTelegramTitle");
      head.append(tag);
    }

    const meta = document.createElement("div");
    meta.className = "site-card-meta";
    const balance = document.createElement("span");
    balance.className = "site-card-balance";
    balance.textContent = info.balanceText;
    const balanceLabel = document.createElement("span");
    balanceLabel.textContent = t("ui.cardBalance");
    meta.append(balanceLabel, balance);
    const usage = document.createElement("div");
    usage.className = "site-card-meta";
    usage.title = info.usageTitle;
    const usageLabel = document.createElement("span");
    usageLabel.textContent = t("ui.todayUsage");
    const usageValue = document.createElement("span");
    usageValue.className = "site-card-usage";
    usageValue.textContent = info.usageText;
    usage.append(usageLabel, usageValue);

    const reward = document.createElement("div");
    reward.className = "site-card-meta";
    const rewardLabel = document.createElement("span");
    rewardLabel.textContent = t("ui.cardReward");
    const rewardValue = document.createElement("span");
    rewardValue.className = "site-card-reward";
    rewardValue.textContent = info.reward.text;
    rewardValue.dataset.positive = String(info.reward.positive);
    reward.append(rewardLabel, rewardValue);
    button.append(head, meta, reward, usage);
    button.addEventListener("click", () => selectSite(site.id));
    grid.append(button);
  }

  $("summary-subtitle").textContent = enabledCount > 0
    ? t("ui.summaryProgress", { done: doneCount, enabled: enabledCount })
    : t("ui.summaryPaused");
}

function renderSiteManager(state) {
  const list = $("site-manager-list");
  const focusedControl = list.contains(document.activeElement) ? {
    siteId: document.activeElement.dataset.siteId,
    action: document.activeElement.dataset.action
  } : null;
  const order = normalizeSettings(state.settings).siteOrder;
  const busy = saving || requesting || requestingAll || refreshingBalance || refreshingAll || Boolean(state.running);
  list.replaceChildren();
  order.forEach((siteId, index) => {
    const item = document.createElement("li");
    item.draggable = !busy;
    item.dataset.siteId = siteId;
    item.dataset.enabled = String(state.sites[siteId].enabled);
    item.addEventListener("dragstart", event => {
      if (busy || saving) { event.preventDefault(); return; }
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", siteId);
      item.dataset.dragging = "true";
    });
    item.addEventListener("dragend", () => { delete item.dataset.dragging; });
    item.addEventListener("dragover", event => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
    });
    item.addEventListener("drop", event => {
      event.preventDefault();
      const draggedId = event.dataTransfer.getData("text/plain");
      const from = order.indexOf(draggedId);
      const to = order.indexOf(siteId);
      if (busy || saving || from < 0 || to < 0 || from === to) return;
      const siteOrder = [...order];
      siteOrder.splice(to, 0, siteOrder.splice(from, 1)[0]);
      void saveSettings({ siteOrder });
    });
    const name = document.createElement("span");
    name.className = "site-manager-name";
    name.textContent = localizeSiteName(siteId);
    const grip = document.createElement("span");
    grip.className = "site-drag-handle";
    grip.textContent = "⠿";
    grip.title = t("ui.dragSite", { site: localizeSiteName(siteId) });
    grip.setAttribute("aria-hidden", "true");
    item.append(grip, name);
    for (const direction of [-1, 1]) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = direction < 0 ? "↑" : "↓";
      button.dataset.siteId = siteId;
      button.dataset.direction = String(direction);
      button.dataset.action = String(direction);
      button.setAttribute("aria-label", t(direction < 0 ? "ui.moveSiteUp" : "ui.moveSiteDown", { site: localizeSiteName(siteId) }));
      button.title = button.getAttribute("aria-label");
      button.disabled = busy || index + direction < 0 || index + direction >= order.length;
      button.addEventListener("click", () => {
        const siteOrder = [...order];
        [siteOrder[index], siteOrder[index + direction]] = [siteOrder[index + direction], siteOrder[index]];
        void saveSettings({ siteOrder });
      });
      item.append(button);
    }
    const toggle = document.createElement("label");
    toggle.className = "site-toggle";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.role = "switch";
    input.dataset.siteId = siteId;
    input.dataset.action = "enabled";
    input.checked = state.sites[siteId].enabled;
    input.disabled = busy;
    input.setAttribute("aria-label", t("ui.enableSite", { site: localizeSiteName(siteId) }));
    toggle.title = input.getAttribute("aria-label");
    input.addEventListener("change", () => void saveSettings({ siteEnabled: { [siteId]: input.checked } }));
    const track = document.createElement("span");
    track.className = "mini-track";
    track.setAttribute("aria-hidden", "true");
    toggle.append(input, track);
    item.append(toggle);
    list.append(item);
  });
  if (focusedControl) {
    const controls = [...list.querySelectorAll("button, input")];
    const target = controls.find(control => control.dataset.siteId === focusedControl.siteId && control.dataset.action === focusedControl.action);
    (target?.disabled ? controls.find(control => control.dataset.siteId === focusedControl.siteId && !control.disabled) : target)?.focus();
  }
}

function renderCredentials(siteState, busy) {
  const panel = $("credentials-panel");
  const site = siteState.site;
  if (!site.requiresCredentials) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const configured = Boolean(siteState.credentials?.configured);
  const showForm = !configured || editingCredSiteId === site.id;
  const siteName = localizeSiteName(site);
  $("credentials-title").textContent = t("ui.credentialsTitle", { site: siteName });
  $("cred-badge").textContent = configured ? t("ui.credSaved") : t("ui.credNotSet");
  $("cred-badge").dataset.configured = String(configured);
  $("credentials-saved").hidden = !configured || showForm;
  $("cred-username-display").textContent = configured
    ? t("ui.credAccountDisplay", { username: siteState.credentials.username })
    : "—";
  $("credentials-form").hidden = !showForm;
  $("cred-cancel").hidden = !configured;
  if (showForm && document.activeElement !== $("cred-username") && !$("cred-username").value && siteState.credentials?.username) {
    $("cred-username").value = siteState.credentials.username;
  }
  $("cred-save").disabled = busy;
  $("cred-edit").disabled = busy;
  $("cred-clear").disabled = busy;
}

function renderTokenPanel(siteState, busy) {
  const { site, tokenUserId } = siteState;
  const panel = $("token-panel");
  const changed = panel.dataset.site !== site.id;
  if (changed) {
    panel.dataset.site = site.id;
    delete panel.dataset.manual;
    $("access-token").value = "";
    $("token-error").hidden = true;
  }
  const tokenRevision = String(siteState.tokenUpdatedAt ?? "");
  const tokenChanged = panel.dataset.tokenRevision !== tokenRevision;
  if (changed || tokenChanged || panel.dataset.tokenUserId !== String(tokenUserId ?? "")) {
    panel.dataset.tokenUserId = String(tokenUserId ?? "");
    panel.dataset.tokenRevision = tokenRevision;
    const previousValue = $("access-token").value;
    if (tokenUserId) void send("GET_ACCESS_TOKEN", { siteId: site.id }).then(saved => {
      if (currentState?.selectedSiteId === site.id && panel.dataset.site === site.id && panel.dataset.tokenRevision === tokenRevision
          && (!$("access-token").value || tokenChanged && $("access-token").value === previousValue && document.activeElement !== $("access-token"))) {
        $("access-token").value = saved.token;
      }
    }).catch(() => {});
  }
  panel.hidden = false;
  $("token-detect").disabled = busy;
  const probe = siteState.credentialProbe;
  const usingWeb = site.tokenMode && !tokenUserId && ["bearer", "signedIn"].includes(probe?.website);
  const showManual = panel.dataset.manual === "true";
  $("token-manual-panel").hidden = !showManual;
  $("token-manual").setAttribute("aria-expanded", String(showManual));
  $("token-manual").disabled = busy;
  $("token-form").hidden = $("token-help").hidden = false;
  const balanceOnly = site.tokenMode === "balance";
  const last = balanceOnly ? siteState.platformBalance : siteState.lastResult;
  const currentMode = Boolean(last?.viaToken) === Boolean(tokenUserId);
  const failed = last?.tokenFallback
    ? ["login_required", "account_changed", "network_error", "server_error", "interface_changed"].includes(last?.status)
    : currentMode && ["login_required", "account_changed"].includes(last?.status);
  const identified = currentMode && (balanceOnly ? last?.status === "ready" : last?.account?.id);
  panel.dataset.failed = String(failed);
  $("token-status").textContent = last?.tokenFallback
    ? t(failed ? "ui.tokenFallbackFailed" : "ui.tokenFallback")
    : tokenUserId
    ? t(failed ? "ui.tokenFailed" : "ui.tokenActive", { id: tokenUserId })
    : t(failed ? "ui.tokenMissing" : identified ? "ui.tokenDetected" : "ui.tokenAuto");
  $("token-hint").textContent = t(!site.tokenMode ? "ui.probeWebsiteOnly" : balanceOnly ? "ui.tokenBalanceHint" : "ui.tokenCheckinHint", { site: localizeSiteName(site) });
  $("token-help").textContent = t(site.protocol.startsWith("sub2api-") ? "ui.sub2TokenHelp" : "ui.tokenHelp");
  $("token-clear").hidden = !tokenUserId;
  $("probe-result").hidden = !probe;
  if (probe) {
    const token = { valid: "ui.probeValid", missing: "ui.probeMissing", unavailable: "ui.probeUnavailable", mismatch: "res.accountChanged" };
    const web = { bearer: "ui.probeBearer", signedIn: "ui.tokenDetected", login: "status.login_required", mismatch: "res.accountChanged",
      verification: "status.verification_required", network: "status.network_error", unknown: "ui.probeUnknown" };
    const webStatus = web[probe.website] && t(web[probe.website]);
    const tokenStatus = usingWeb ? t("ui.webLoginReady") : token[probe.accessToken] && t(token[probe.accessToken]);
    $("probe-result").textContent = [formatTime(probe.checkedAt, true), webStatus, tokenStatus].filter(Boolean).join(" · ");
    if (!failed) $("token-status").textContent = tokenUserId ? t("ui.tokenActive", { id: tokenUserId }) : webStatus || tokenStatus;
  } else if (!site.tokenMode && failed) {
    $("token-status").textContent = statusLabel(last.status);
  }
  for (const input of $("token-form").elements) input.disabled = busy;
}

function modelErrorText(error) {
  const key = ({
    invalid_endpoint: "modelErrorInvalidEndpoint",
    invalid_key: "modelErrorInvalidKey",
    network_error: "modelErrorNetwork",
    unsupported_endpoint: "modelErrorUnsupported",
    rate_limited: "modelErrorRateLimited",
    server_error: "modelErrorServer",
    invalid_response: "modelErrorResponse",
    model_config_missing: "modelErrorMissing",
    host_permission_required: "modelErrorPermission",
    host_permission_denied: "modelPermissionDenied",
    model_site_tab_required: "modelErrorSiteTab",
    model_key_not_found: "modelErrorKeyNotFound",
    model_config_not_verified: "modelErrorNotVerified",
    model_discovery_expired: "modelErrorDiscoveryExpired",
    unsupported_responses: "modelErrorResponsesUnsupported",
    response_failed: "modelTestFailed",
    response_incomplete: "modelTestIncomplete",
    model_test_timeout: "modelTestTimeout",
    model_test_empty: "modelTestEmpty",
    model_forbidden: "modelTestForbidden",
    model_quota_exceeded: "modelTestQuota",
    invalid_model: "modelErrorGeneric"
  })[error?.message] ?? "modelErrorGeneric";
  return t(`ui.${key}`);
}

function renderModels(siteState, busy) {
  const panel = $("model-panel");
  const modelApi = siteState.modelApi ?? {};
  const changed = panel.dataset.site !== siteState.site.id;
  const configuration = JSON.stringify([modelApi.endpoint, modelApi.updatedAt]);
  if (panel.dataset.configuration !== configuration) modelTestResults.clear();
  panel.dataset.configuration = configuration;
  if (changed) {
    editingModel = false;
    modelTestModel = null;
    modelTestResults.clear();
    panel.dataset.site = siteState.site.id;
    $("model-endpoint").value = modelApi.endpoint ?? "";
    $("model-key").value = "";
    $("model-choice").hidden = true;
    $("model-feedback").hidden = true;
    $("model-search").value = "";
  } else if (panel.dataset.savedEndpoint !== (modelApi.endpoint ?? "")) {
    $("model-endpoint").value = modelApi.endpoint ?? "";
  }
  panel.dataset.savedEndpoint = modelApi.endpoint ?? "";
  const models = Array.isArray(modelApi.catalog?.models) ? modelApi.catalog.models : [];
  const editing = !modelApi.configured || editingModel;
  $("model-editor").hidden = !editing;
  $("model-saved-summary").hidden = editing;
  $("model-saved-endpoint").textContent = modelApi.endpoint ?? "";
  $("model-config-status").textContent = t(modelApi.configured ? "ui.modelsVerified" : "ui.credNotSet");
  $("model-config-status").dataset.configured = String(Boolean(modelApi.configured));
  $("model-hint").textContent = modelApi.configured ? t("ui.modelsConfigured") : t("ui.modelsHint");
  $("model-hint").hidden = Boolean(modelApi.configured) && !editing;
  $("model-key").placeholder = t(modelApi.configured ? "ui.modelsKeySavedPlaceholder" : "ui.modelsKeyPlaceholder");
  $("model-clear").hidden = !modelApi.configured;
  $("model-cancel").hidden = !modelApi.configured;
  $("model-discover").disabled = busy || modelBusy;
  $("model-refresh").disabled = busy || modelBusy || !modelApi.configured;
  $("model-save").disabled = busy || modelBusy;
  $("model-clear").disabled = busy || modelBusy;
  $("model-endpoint").disabled = busy || modelBusy;
  $("model-key").disabled = busy || modelBusy;
  $("model-choice").disabled = busy || modelBusy;
  $("model-copy-endpoint").disabled = busy || modelBusy;
  $("model-copy-key").disabled = busy || modelBusy;
  for (const id of ["model-edit", "model-cancel", "model-copy-saved-endpoint", "model-copy-saved-key"]) $(id).disabled = busy || modelBusy;
  renderModelList(models);
}

function renderModelList(models = currentState?.sites[currentState.selectedSiteId]?.modelApi?.catalog?.models ?? []) {
  const query = $("model-search").value.trim().toLowerCase();
  const filtered = models.filter(model => model.toLowerCase().includes(query));
  $("model-count").textContent = query ? `${filtered.length} / ${models.length}` : String(models.length);
  $("model-search").hidden = !models.length;
  $("model-empty").hidden = filtered.length > 0;
  $("model-empty").textContent = t(query && models.length ? "ui.modelsNoMatch" : "ui.modelsNoCatalog");
  const list = $("model-list");
  list.replaceChildren();
  for (const model of filtered) {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.className = "model-name";
    name.textContent = model;
    const test = document.createElement("button");
    test.className = "link-btn model-test";
    test.type = "button";
    test.textContent = modelTestModel === model ? t("ui.modelTesting") : t("ui.modelTest");
    test.disabled = modelBusy || $("model-refresh").disabled || editingModel;
    test.setAttribute("aria-busy", String(modelTestModel === model));
    test.setAttribute("aria-label", t("ui.modelTestAria", { model }));
    test.addEventListener("click", () => void testListedModel(model));
    item.append(name, test);
    const result = modelTestResults.get(`${currentState?.selectedSiteId}:${model}`);
    if (result) {
      const status = document.createElement("span");
      status.setAttribute("role", "status");
      status.className = `model-test-result${result.error ? " is-error" : ""}`;
      status.textContent = result.error ? modelErrorText({ message: result.error })
        : t("ui.modelTestSuccess", { time: result.durationMs });
      item.append(status);
    }
    list.append(item);
  }
}

async function testListedModel(model) {
  if (!currentState || modelBusy || $("model-refresh").disabled || editingModel) return;
  const siteId = currentState.selectedSiteId;
  modelBusy = true;
  modelTestModel = model;
  modelTestResults.delete(`${siteId}:${model}`);
  render(currentState);
  try {
    const result = await send("TEST_MODEL", { siteId, model });
    if (currentState.selectedSiteId !== siteId) return;
    modelTestResults.set(`${siteId}:${model}`, { durationMs: result.durationMs });
  } catch (error) {
    if (currentState.selectedSiteId !== siteId) return;
    modelTestResults.set(`${siteId}:${model}`, { error: error?.message || "network_error" });
  } finally {
    modelBusy = false;
    modelTestModel = null;
    if (currentState) render(currentState);
  }
}

$("model-search").addEventListener("input", () => renderModelList());
$("model-edit").addEventListener("click", () => {
  editingModel = true;
  modelTestResults.clear();
  render(currentState);
  $("model-endpoint").focus();
});
$("model-cancel").addEventListener("click", () => {
  editingModel = false;
  $("model-key").value = "";
  $("model-endpoint").value = currentState.sites[currentState.selectedSiteId].modelApi.endpoint;
  $("model-choice").hidden = true;
  setModelFeedback("");
  render(currentState);
  $("model-edit").focus();
});

function render(state) {
  if (!state.sites[state.selectedSiteId]?.enabled) {
    const firstEnabled = normalizeSettings(state.settings).siteOrder.find(siteId => state.sites[siteId].enabled);
    if (firstEnabled) state = { ...state, selectedSiteId: firstEnabled };
  }
  currentState = state;
  document.documentElement.lang = setLocale(state.settings?.locale);
  applyLabels();
  $("locale-select").value = document.documentElement.lang;
  $("locale-select").disabled = saving;
  renderSiteGrid(state);
  renderSiteManager(state);

  const selectedId = state.selectedSiteId || DEFAULT_SITE_ID;
  const siteState = state.sites[selectedId] ?? state.sites[DEFAULT_SITE_ID];
  const site = siteState.site;
  if (detailSiteId !== site.id) {
    detailSiteId = site.id;
    showDetailTab("overview");
    editingCredSiteId = null;
    $("cred-username").value = "";
    $("cred-password").value = "";
  }
  $("detail-site-name").textContent = localizeSiteName(site);
  $("detail-site-host").textContent = site.balanceOrigins?.length ? new URL(site.balanceOrigins[0]).hostname : site.host;
  const siteName = localizeSiteName(site);
  const scheduleNote = localizeSiteScheduleNote(site);
  const info = evaluateSiteStatus(siteState, state.running);
  const { result, complete, credit, verified, warning, included } = info;
  const anyRunning = requesting || requestingAll || refreshingBalance || refreshingAll || Boolean(state.running);
  const currentRunning = requesting || refreshingBalance || info.isSiteRunning;

  const panel = $("status-panel");
  panel.dataset.status = currentRunning ? "running" : warning ? "warning" : verified || complete ? "success" : "pending";
  panel.setAttribute("aria-busy", String(currentRunning));
  $("status-mark").textContent = currentRunning ? "↻" : warning ? "!" : verified || complete ? "✓" : "·";
  $("status-title").textContent = currentRunning
    ? (refreshingBalance || state.running?.operation === "probe"
      ? t("ui.probingTitle", { site: siteName })
      : t("ui.checkingSiteTitle", { site: siteName }))
    : warning ? (statusLabel(result.status) !== `status.${result.status}` ? statusLabel(result.status) : statusLabel("failure"))
    : complete ? t("ui.todayCheckedIn")
    : !included ? t("ui.sitePausedTitle", { site: siteName })
    : t("ui.waitingCycleTitle");

  $("status-message").textContent = currentRunning
    ? t("ui.connectingSiteMessage", { site: siteName })
    : warning || (result?.day === siteState.today && result.messageKey === "res.balanceFull") ? formatResultMessage(result)
    : complete ? credit.detail
    : result?.tokenFallback ? t("ui.tokenFallback")
    : siteState.tokenUserId && site.tokenMode === "checkin" ? t("ui.tokenActive", { id: siteState.tokenUserId })
    : !included ? t("ui.sitePausedMessage")
      : t("ui.firstUseMessage", { host: site.host, note: scheduleNote });
  $("status-message").hidden = Boolean(complete && !warning && !currentRunning);
  const account = site.balanceOrigins
    ? siteState.platformBalance?.status === "ready" ? siteState.platformBalance.account : null
    : siteState.account;
  $("account").textContent = account?.username || (account?.id ? `${siteName} #${account.id}`
    : t(site.balanceOrigins && siteState.platformBalance?.status === "login_required" ? "ui.platformLogin" : "ui.waitingAccount"));

  renderCredentials(siteState, saving || anyRunning || !siteState.enabled);
  renderTokenPanel(siteState, saving || anyRunning || !siteState.enabled);
  renderModels(siteState, saving || anyRunning || !siteState.enabled);
  $("check-all").disabled = saving || anyRunning || !SITES.some(site => state.sites[site.id].enabled);
  const checkAllLabel = requestingAll || (state.running && !state.running.siteId && state.running.operation !== "probe")
    ? t("ui.runningAll")
    : t("ui.checkAll");
  $("check-all").title = checkAllLabel;
  $("check-all").setAttribute("aria-label", checkAllLabel);
  $("refresh-all").disabled = $("check-all").disabled;
  const refreshAllBusy = refreshingAll || state.running?.operation === "probe";
  const refreshAllLabel = refreshAllBusy ? t("ui.refreshingAll") : t("ui.refreshBalance");
  $("refresh-all").title = refreshAllLabel;
  $("refresh-all").setAttribute("aria-label", refreshAllLabel);
  $("refresh-all").setAttribute("aria-busy", String(Boolean(refreshAllBusy)));
  $("refresh-balance").disabled = saving || anyRunning || !siteState.enabled;
  $("check-now").disabled = saving || anyRunning || !siteState.enabled;
  $("open-console").disabled = !siteState.enabled;
  $("check-label").textContent = t(currentRunning ? "ui.checkingEllipsis" : complete ? "ui.verifyStatus" : "ui.checkInNow");
  $("account-help").hidden = !(result?.status === "login_required" || result?.status === "account_changed" || site.requiresCredentials && !siteState.credentials?.configured);


}

function setModelFeedback(message, error = false) {
  const element = $("model-feedback");
  element.textContent = message;
  element.dataset.error = String(error);
  element.hidden = !message;
}

async function copyModelValue(field, saved = false) {
  if (!currentState || modelBusy) return;
  const siteId = currentState.selectedSiteId;
  let value = saved ? (field === "endpoint" ? currentState.sites[siteId].modelApi.endpoint : "")
    : $(field === "key" ? "model-key" : "model-endpoint").value.trim();
  try {
    // Read saved secrets only on explicit copy; never put them in the public snapshot.
    if (field === "key" && !value) value = (await send("GET_MODEL_API_KEY", { siteId })).key;
    if (currentState.selectedSiteId !== siteId) return;
    if (!value) {
      setModelFeedback(t("ui.modelsCopyEmpty"), true);
      return;
    }
    await navigator.clipboard.writeText(value);
    if (currentState.selectedSiteId === siteId) setModelFeedback(t("ui.modelsCopied"));
  } catch {
    if (currentState.selectedSiteId === siteId) setModelFeedback(t("ui.modelsCopyFailed"), true);
  }
}

$("model-copy-endpoint").addEventListener("click", () => void copyModelValue("endpoint"));
$("model-copy-key").addEventListener("click", () => void copyModelValue("key"));
$("model-copy-saved-endpoint").addEventListener("click", () => void copyModelValue("endpoint", true));
$("model-copy-saved-key").addEventListener("click", () => void copyModelValue("key", true));

async function runModelRequest(type, extra = {}) {
  if (!currentState || modelBusy) return;
  const siteId = currentState.selectedSiteId;
  if (type === "GET_MODELS") modelTestResults.clear();
  if (type === "DISCOVER_MODEL_API") $("model-choice").hidden = true;
  modelBusy = true;
  setModelFeedback(t(type === "DISCOVER_MODEL_API" ? "ui.modelsDetecting" : "ui.modelsLoading"));
  render(currentState);
  try {
    const result = await send(type, { siteId, ...extra });
    if (currentState.selectedSiteId !== siteId) return;
    if (type === "DISCOVER_MODEL_API" && result.choices) {
      const select = $("model-choice");
      select.replaceChildren(new Option(t("ui.modelsChooseKey"), ""));
      for (const choice of result.choices) select.append(new Option(choice.name, choice.id));
      select.hidden = false;
      setModelFeedback(t("ui.modelsChooseKey"));
      currentState = await send("GET_STATE");
      if (currentState) {
        render(currentState);
        $("model-endpoint").value = result.endpoint ?? "";
        $("model-choice").hidden = false;
      }
    } else if (type === "DISCOVER_MODEL_API" && result.detected) {
      setModelFeedback(t(result.configured ? "ui.modelsDetected" : "ui.modelsDetectedDraft"));
    }
    else if (result?.models) setModelFeedback(result.models.length ? t("ui.modelLoaded", { count: result.models.length }) : t("ui.modelEmpty"));
    currentState = await send("GET_STATE");
    if (currentState.selectedSiteId === siteId && type === "DISCOVER_MODEL_API" && result.detected) {
      render(currentState);
      $("model-endpoint").value = result.endpoint ?? "";
      $("model-key").value = result.key ?? "";
      $("model-choice").hidden = true;
      editingModel = !result.configured;
    }
  } catch (error) {
    setModelFeedback(modelErrorText(error), true);
    try { currentState = await send("GET_STATE"); } catch { /* Keep the current snapshot. */ }
  } finally {
    modelBusy = false;
    if (currentState) render(currentState);
  }
}

$("model-discover").addEventListener("click", () => void runModelRequest("DISCOVER_MODEL_API"));
$("model-choice").addEventListener("change", () => {
  const choiceId = $("model-choice").value;
  if (choiceId) void runModelRequest("DISCOVER_MODEL_API", { choiceId });
});
$("model-refresh").addEventListener("click", () => void runModelRequest("GET_MODELS"));

$("model-form").addEventListener("submit", event => {
  event.preventDefault();
  if (!currentState || modelBusy) return;
  modelTestResults.clear();
  const siteId = currentState.selectedSiteId;
  const endpoint = $("model-endpoint").value.trim();
  const key = $("model-key").value;
  let pattern;
  try { pattern = `${new URL(normalizeModelEndpoint(endpoint)).origin}/*`; }
  catch (error) { setModelFeedback(modelErrorText(error), true); return; }
  // Invoke the permission prompt directly within the user gesture. The key stays in the popup-to-worker message only.
  modelBusy = true;
  setModelFeedback(t("ui.modelsValidating"));
  render(currentState);
  void chrome.permissions.request({ origins: [pattern] }).then(async granted => {
    if (!granted) throw new Error("host_permission_denied");
    const saved = await send("SAVE_MODEL_API", { siteId, config: { endpoint, key } });
    if (currentState.selectedSiteId !== siteId) return;
    editingModel = false;
    $("model-key").value = "";
    setModelFeedback(saved.models.length ? t("ui.modelLoaded", { count: saved.models.length }) : t("ui.modelEmpty"));
    currentState = await send("GET_STATE");
  }).catch(async error => {
    setModelFeedback(modelErrorText(error), true);
    try { currentState = await send("GET_STATE"); } catch { /* Keep the current snapshot. */ }
  }).finally(() => {
    modelBusy = false;
    if (currentState) render(currentState);
  });
});

$("model-clear").addEventListener("click", async () => {
  if (!currentState || modelBusy) return;
  modelBusy = true;
  setModelFeedback("");
  render(currentState);
  try {
    currentState = await send("CLEAR_MODEL_API", { siteId: currentState.selectedSiteId });
    $("model-key").value = "";
    $("model-endpoint").value = "";
  } catch (error) { setModelFeedback(modelErrorText(error), true); }
  finally {
    modelBusy = false;
    if (currentState) render(currentState);
  }
});

async function refresh() {
  try { render(await send("GET_STATE")); } catch (error) { feedback(error.message, true); }
}

$("check-now").addEventListener("click", async () => {
  if (!currentState) return;
  const siteId = currentState.selectedSiteId || DEFAULT_SITE_ID;
  const siteState = currentState.sites[siteId];
  const record = latestQuotaRecord(siteState, siteState.account?.id, siteState.today);
  requesting = true;
  feedback("");
  render(currentState);
  try {
    const complete = siteState.account?.id && siteState.completed?.[siteState.account.id] === siteState.today;
    currentState = await send("CHECK_NOW", { siteId,
      force: !complete && Boolean(record && !["increased", "confirmed"].includes(describeCredit(record).kind)) });
  } catch (error) { feedback(error.message, true); }
  finally {
    requesting = false;
    if (currentState) render(currentState);
  }
});

$("check-all").addEventListener("click", async () => {
  requestingAll = true;
  feedback("");
  if (currentState) render(currentState);
  try {
    currentState = await send("CHECK_NOW", { all: true });
  } catch (error) { feedback(error.message, true); }
  finally {
    requestingAll = false;
    if (currentState) render(currentState);
  }
});

$("refresh-balance").addEventListener("click", async () => {
  if (!currentState) return;
  refreshingBalance = true;
  feedback("");
  render(currentState);
  try {
    currentState = await send("REFRESH_BALANCE", { siteId: currentState.selectedSiteId || DEFAULT_SITE_ID });
  } catch (error) { feedback(error.message, true); }
  finally {
    refreshingBalance = false;
    if (currentState) render(currentState);
  }
});

$("refresh-all").addEventListener("click", async () => {
  if (!currentState) return;
  refreshingAll = true;
  feedback("");
  render(currentState);
  try {
    currentState = await send("REFRESH_BALANCE", { all: true });
  } catch (error) { feedback(error.message, true); }
  finally {
    refreshingAll = false;
    if (currentState) render(currentState);
  }
});

async function saveSettings(extraPatch = {}) {
  if (saving || !currentState) return;
  saving = true;
  $("check-all").disabled = true;
  $("refresh-all").disabled = true;
  $("locale-select").disabled = true;
  for (const control of $("site-manager-list").querySelectorAll("button, input")) control.disabled = true;
  for (const item of $("site-manager-list").children) item.draggable = false;
  try {
    currentState = await send("SET_SETTINGS", {
      settings: extraPatch
    });
    if (!currentState.sites[currentState.selectedSiteId]?.enabled) {
      const firstEnabled = normalizeSettings(currentState.settings).siteOrder.find(siteId => currentState.sites[siteId].enabled);
      if (firstEnabled) currentState = await send("SELECT_SITE", { siteId: firstEnabled });
    }
    setLocale(currentState.settings.locale);
    feedback(t("ui.saved"));
  } catch (error) { feedback(error.message, true); }
  finally {
    saving = false;
    if (currentState) render(currentState);
  }
}

$("locale-select").addEventListener("change", event => {
  void saveSettings({ locale: event.target.value });
});

$("open-console").addEventListener("click", async () => {
  try {
    await send("OPEN_CONSOLE", { siteId: currentState?.selectedSiteId || DEFAULT_SITE_ID });
    window.close();
  } catch (error) { feedback(error.message, true); }
});

async function updateAccessToken(clear) {
  const siteId = $("token-panel").dataset.site;
  if (saving || !siteId || currentState?.selectedSiteId !== siteId) return;
  const token = $("access-token").value;
  $("access-token").value = "";
  $("token-error").hidden = true;
  saving = true;
  render(currentState);
  try {
    currentState = await (clear ? send("CLEAR_ACCESS_TOKEN", { siteId }) : send("SAVE_ACCESS_TOKEN", { siteId, token }));
    if (!clear && currentState.selectedSiteId === siteId) $("access-token").value = token.trim().replace(/^Bearer +/i, "");
    if (currentState.selectedSiteId === siteId) delete $("token-panel").dataset.manual;
  } catch (error) {
    if (currentState.selectedSiteId === siteId) {
      try { currentState = await send("GET_STATE"); } catch { /* Keep the current view if the worker is restarting. */ }
      $("token-error").textContent = error.message;
      $("token-error").hidden = false;
    }
  } finally {
    saving = false;
    render(currentState);
  }
}

$("token-form").addEventListener("submit", event => {
  event.preventDefault();
  void updateAccessToken(false);
});
$("token-clear").addEventListener("click", () => void updateAccessToken(true));
$("token-manual").addEventListener("click", () => {
  const panel = $("token-panel");
  panel.dataset.manual = String(panel.dataset.manual !== "true");
  render(currentState);
  if (panel.dataset.manual === "true") $("access-token").focus();
});
$("token-detect").addEventListener("click", async () => {
  const siteId = currentState?.selectedSiteId;
  if (saving || !siteId) return;
  saving = true;
  delete $("token-panel").dataset.manual;
  $("token-error").hidden = true;
  render(currentState);
  $("probe-result").hidden = false;
  $("probe-result").textContent = t("ui.probeRunning");
  try {
    const detected = await send("DETECT_CREDENTIALS", { siteId });
    const detectedToken = detected.detectedCredential?.kind === "accessToken" ? detected.detectedCredential.token : "";
    delete detected.detectedCredential;
    currentState = detected;
    if (detectedToken && currentState.sites[siteId]?.tokenUserId) {
      $("access-token").value = detectedToken;
    }
  } catch (error) {
    feedback(error.message, true);
  } finally {
    saving = false;
    render(currentState);
  }
});

$("cred-edit").addEventListener("click", () => {
  if (!currentState) return;
  const siteId = currentState.selectedSiteId || DEFAULT_SITE_ID;
  editingCredSiteId = siteId;
  $("cred-username").value = currentState.sites[siteId]?.credentials?.username || "";
  $("cred-password").value = "";
  render(currentState);
  $("cred-password").focus();
});

$("cred-cancel").addEventListener("click", () => {
  editingCredSiteId = null;
  $("cred-password").value = "";
  if (currentState) render(currentState);
});

$("cred-clear").addEventListener("click", async () => {
  if (!currentState) return;
  const siteId = currentState.selectedSiteId || DEFAULT_SITE_ID;
  saving = true;
  render(currentState);
  try {
    currentState = await send("CLEAR_CREDENTIALS", { siteId });
    editingCredSiteId = null;
    $("cred-username").value = "";
    $("cred-password").value = "";
    feedback(t("ui.credCleared"));
  } catch (error) { feedback(error.message, true); }
  finally {
    saving = false;
    if (currentState) render(currentState);
  }
});

$("credentials-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!currentState) return;
  const siteId = currentState.selectedSiteId || DEFAULT_SITE_ID;
  const username = $("cred-username").value.trim();
  const password = $("cred-password").value;
  if (!username || !password) {
    feedback(t("ui.credMissingInput"), true);
    return;
  }
  saving = true;
  feedback("");
  render(currentState);
  try {
    currentState = await send("SAVE_CREDENTIALS", { siteId, credentials: { username, password } });
    editingCredSiteId = null;
    $("cred-password").value = "";
    feedback(t("ui.credSavedHint"));
  } catch (error) { feedback(error.message, true); }
  finally {
    saving = false;
    if (currentState) render(currentState);
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[STORAGE_KEY]) void refresh();
});

applyLabels();
void refresh();
