const acceptedStatuses = new Set(["success", "already"]);
const finite = value => typeof value === "number" && Number.isFinite(value);
const safeQuota = value => finite(value) && value >= 0 ? value : null;

export function quotaEvidence(record) {
  if (!record) return { kind: "unknown", balanceChangeQuota: null, creditChangeQuota: null };
  const before = safeQuota(record.beforeQuota);
  const after = safeQuota(record.afterQuota);
  const usedBefore = safeQuota(record.usedBeforeQuota);
  const usedAfter = safeQuota(record.usedAfterQuota);
  const balanceChangeQuota = before !== null && after !== null ? after - before : null;
  const creditChangeQuota = balanceChangeQuota !== null && usedBefore !== null && usedAfter !== null
    ? balanceChangeQuota + usedAfter - usedBefore : null;
  const increase = creditChangeQuota ?? balanceChangeQuota;
  // Explicit award receipts remain valid while the separately rendered balance is stale.
  if (["jarvis", "openminds"].includes(record.siteId) && record.serverCheckedIn && safeQuota(record.reportedRewardQuota) !== null) {
    const capped = record.siteId === "jarvis" && record.reportedRewardQuota === 0;
    const kind = !capped && increase > 0 ? "increased" : "confirmed";
    return { kind, balanceChangeQuota, creditChangeQuota, capped };
  }
  const kind = increase !== null && increase > 0
    ? "increased"
    : acceptedStatuses.has(record.apiStatus)
      ? before === null || after === null
        ? !record.legacy && record.serverCheckedIn && before === null && (after !== null || record.noBalanceFeed === true) ? "confirmed" : "unknown"
        : "pending"
      : "unconfirmed";
  return { kind, balanceChangeQuota, creditChangeQuota };
}

export function quotaRecordKey(accountId, day, siteId) {
  return siteId && siteId !== "anyrouter" ? `${siteId}:${accountId}:${day}` : `${accountId}:${day}`;
}

export function latestQuotaRecord(stateOrSiteState, accountId = stateOrSiteState?.account?.id, day) {
  return stateOrSiteState?.quotaRecords?.find(record => String(record.account.id) === String(accountId)
    && (!day || record.day === day)) ?? null;
}

export function upsertQuotaRecord(records, result, siteId = result?.siteId ?? "anyrouter") {
  if (!result.account?.id || !/^\d{4}-\d{2}-\d{2}$/.test(result.day)) return records;
  const key = quotaRecordKey(result.account.id, result.day, siteId);
  const previous = records.find(record => record.key === key
    || (siteId === "anyrouter" && record.key === `${result.account.id}:${result.day}`));
  const hasPost = result.posted === true;
  const serverConfirmed = hasPost || result.serverCheckedIn === true;
  const record = {
    key, siteId, day: result.day, account: result.account,
    beforeQuota: null, usedBeforeQuota: null,
    afterQuota: null, usedAfterQuota: null,
    beforeAt: null, checkedAt: result.timestamp,
    apiStatus: null, message: "", lastCheckStatus: result.status,
    reportedRewardQuota: null, serverCheckedIn: false, noBalanceFeed: false, legacy: false,
    ...previous,
    key, siteId
  };
  record.account = result.account;
  // A balance read before the first confirmed award is not a post-check-in balance.
  if (["keyruo", "jarvis"].includes(siteId) && result.serverCheckedIn && !previous?.serverCheckedIn && result.balanceQuota == null) {
    record.afterQuota = null;
    record.checkedAt = result.balanceCheckedAt ?? result.timestamp;
  }
  if (result.serverCheckedIn === true) record.serverCheckedIn = true;
  if (result.noBalanceFeed === true) record.noBalanceFeed = true;
  if (hasPost && record.beforeQuota === null && safeQuota(result.balanceBeforeQuota) !== null) {
    record.beforeQuota = safeQuota(result.balanceBeforeQuota);
    record.usedBeforeQuota = safeQuota(result.usedBeforeQuota);
    record.beforeAt = result.balanceBeforeAt ?? result.timestamp;
    record.legacy = false;
  }
  if (safeQuota(result.balanceQuota) !== null) {
    record.afterQuota = result.balanceQuota;
    record.usedAfterQuota = safeQuota(result.usedQuota);
    record.checkedAt = result.balanceCheckedAt ?? result.timestamp;
  }
  if ((acceptedStatuses.has(result.status) && serverConfirmed && record.apiStatus !== "success")
    || !record.apiStatus || (hasPost && !acceptedStatuses.has(record.apiStatus))) {
    record.apiStatus = result.status;
    record.message = result.message;
  }
  if (safeQuota(result.rewardQuota) !== null) record.reportedRewardQuota = result.rewardQuota;
  record.lastCheckStatus = result.status;
  record.lastCheckMessage = result.message;
  record.updatedAt = result.timestamp;
  return [record, ...records.filter(item => item !== previous && item.key !== key)]
    .sort((a, b) => b.day.localeCompare(a.day) || (b.updatedAt ?? b.checkedAt) - (a.updatedAt ?? a.checkedAt))
    .slice(0, 180);
}

export function normalizeQuotaRecords(value, history = [], siteId = "anyrouter") {
  let records = Array.isArray(value) ? value.filter(record => record?.account?.id
    && /^\d{4}-\d{2}-\d{2}$/.test(record.day)).slice(0, 180).map(record => ({
      ...record, siteId, key: quotaRecordKey(record.account.id, record.day, siteId)
    })) : [];
  // Old entries contain only a post-request balance. Never invent a pre-checkin baseline.
  for (const result of [...history].reverse()) {
    if (!result?.account?.id || !result.day) continue;
    const key = quotaRecordKey(result.account.id, result.day, siteId);
    if (records.some(record => record.key === key)) continue;
    const candidates = history.filter(item => item.account?.id === result.account.id && item.day === result.day);
    const latest = candidates[0] ?? result;
    const accepted = candidates.find(item => acceptedStatuses.has(item.status));
    records = upsertQuotaRecord(records, { ...latest, siteId, posted: false, serverCheckedIn: false }, siteId);
    const record = records.find(item => item.key === key);
    if (record) {
      record.legacy = true;
      record.apiStatus = accepted?.status ?? latest.status;
      record.message = accepted?.message ?? latest.message;
      record.afterQuota = safeQuota(latest.balanceQuota);
      record.checkedAt = latest.timestamp;
    }
  }
  return records;
}
