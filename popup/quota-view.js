import { formatQuota, formatQuotaChange, formatTime } from "../lib/core.js";
import { quotaEvidence } from "../lib/quota-ledger.js";
import { t } from "../lib/i18n.js";

export function describeCredit(record, currency = "USD") {
  const evidence = quotaEvidence(record);
  const accepted = ["success", "already"].includes(record?.apiStatus);
  const amount = evidence.creditChangeQuota ?? evidence.balanceChangeQuota;
  const title = evidence.kind === "increased" ? t("credit.increasedTitle")
    : evidence.kind === "confirmed" ? t("credit.confirmedTitle")
    : accepted ? t("credit.pendingTitle") : t("credit.waitingTitle");
  const detail = evidence.capped ? t("credit.capped")
    : ["jarvis", "openminds"].includes(record?.siteId) && evidence.kind === "confirmed" && record.reportedRewardQuota != null
    ? t("credit.receiptConfirmed", { reward: formatQuotaChange(record.reportedRewardQuota, currency) })
    : currency === "POINTS" && accepted && record.serverCheckedIn
    ? t("credit.botConfirmed")
    : evidence.kind === "increased"
    ? t("credit.increasedDetail", { amount: formatQuotaChange(amount, currency) })
    : evidence.kind === "confirmed" ? (record?.reportedRewardQuota != null
      ? t("credit.confirmedWithRewardDetail", { reward: formatQuotaChange(record.reportedRewardQuota, currency) })
      : t("credit.confirmedNoRewardDetail"))
    : record?.legacy ? t("credit.legacyDetail")
    : evidence.kind === "pending" ? t("credit.pendingDetail")
    : accepted ? t("credit.acceptedUnknownDetail") : t("credit.waitingDetail");
  const change = currency === "POINTS" ? record?.reportedRewardQuota : evidence.balanceChangeQuota;
  return { ...evidence, amount, title, detail, accepted, change };
}

export function describeCheckinReward(record, currency = "USD") {
  const confirmed = record?.serverCheckedIn && ["success", "already"].includes(record.apiStatus);
  const reward = record?.reportedRewardQuota;
  if (confirmed && Number.isFinite(reward) && reward >= 0) {
    return { text: reward > 0 ? formatQuotaChange(reward, currency) : t("ui.rewardNone"), confirmed: true, positive: reward > 0 };
  }
  const key = ["success", "already"].includes(record?.apiStatus)
    ? (confirmed ? "ui.rewardUnknown" : "ui.rewardPending")
    : "ui.rewardNoRecord";
  return { text: t(key), confirmed: false, positive: false };
}

export function renderQuotaSummary(record, elements, currency = "USD") {
  const evidence = describeCredit(record, currency);
  elements.before.textContent = formatQuota(record?.beforeQuota, currency);
  elements.after.textContent = formatQuota(record?.afterQuota, currency);
  elements.change.textContent = formatQuotaChange(evidence.change, currency);
  elements.change.dataset.positive = String(evidence.change > 0);
  let note = "";
  if (evidence.creditChangeQuota !== null && evidence.creditChangeQuota !== evidence.balanceChangeQuota) {
    note = t("ui.ledgerConsumedNote", {
      used: formatQuota(record.usedAfterQuota - record.usedBeforeQuota, currency),
      total: formatQuotaChange(evidence.creditChangeQuota, currency)
    });
  } else if (currency !== "POINTS" && record?.reportedRewardQuota != null) {
    note = t("ui.ledgerReportedNote", { reward: formatQuota(record.reportedRewardQuota, currency) });
  }
  elements.note.textContent = note;
  elements.note.hidden = !note;
  elements.checked.textContent = record?.checkedAt
    ? t("ui.checkedAt", { time: formatTime(record.checkedAt, true) })
    : t("ui.noQuotaRecords");
}

export function renderQuotaRecords(records, accountId, body, empty, currency = "USD") {
  body.replaceChildren();
  const selected = records.filter(record => !accountId || record.account.id === accountId).slice(0, 30);
  empty.hidden = selected.length > 0;
  for (const record of selected) {
    const evidence = describeCredit(record, currency);
    const row = document.createElement("tr");
    const date = document.createElement("th");
    date.scope = "row";
    date.textContent = record.day.slice(5).replace("-", "/");
    date.title = `${record.day} · ${record.account.username}`;
    const status = document.createElement("span");
    status.className = "ledger-status";
    status.textContent = evidence.kind === "increased" ? t("ui.ledgerIncreased")
      : evidence.kind === "confirmed" ? t("ui.ledgerConfirmed")
      : record.legacy ? t("ui.ledgerNoBaseline")
      : evidence.accepted ? t("ui.ledgerPending") : t("ui.ledgerUnconfirmed");
    status.dataset.positive = String(evidence.kind === "increased" || evidence.kind === "confirmed");
    date.append(status);
    const before = document.createElement("td");
    before.textContent = formatQuota(record.beforeQuota, currency);
    const after = document.createElement("td");
    after.textContent = formatQuota(record.afterQuota, currency);
    const change = document.createElement("td");
    change.textContent = formatQuotaChange(evidence.change, currency);
    change.dataset.positive = String(evidence.change > 0);
    if (evidence.creditChangeQuota !== null && evidence.creditChangeQuota !== evidence.balanceChangeQuota) {
      change.title = t("ui.ledgerConsumedTitle", {
        used: formatQuota(record.usedAfterQuota - record.usedBeforeQuota, currency),
        total: formatQuotaChange(evidence.creditChangeQuota, currency)
      });
    } else if (evidence.kind === "confirmed" && record.reportedRewardQuota != null) {
      change.title = t("ui.ledgerReportedTitle", {
        reward: formatQuotaChange(record.reportedRewardQuota, currency)
      });
    }
    row.append(date, before, after, change);
    body.append(row);
  }
}
