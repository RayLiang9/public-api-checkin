import test from "node:test";
import assert from "node:assert/strict";
import { normalizeState } from "../lib/core.js";
import { quotaEvidence, upsertQuotaRecord } from "../lib/quota-ledger.js";

const account = { id: "101", username: "test" };
const base = { account, day: "2026-11-10", timestamp: 1794240600000,
  status: "success", posted: true, balanceBeforeQuota: 500_000, balanceQuota: 13_000_000 };

test("额度记录保存真实前后值与差额", () => {
  const [record] = upsertQuotaRecord([], base);
  assert.equal(record.beforeQuota, 500_000);
  assert.equal(record.afterQuota, 13_000_000);
  assert.equal(quotaEvidence(record).balanceChangeQuota, 12_500_000);
  assert.equal(quotaEvidence(record).kind, "increased");
});

test("签到期间有消耗时按余额和累计使用核对额度变化", () => {
  const record = { apiStatus: "success", beforeQuota: 100_000_000, afterQuota: 97_500_000,
    usedBeforeQuota: 20_000_000, usedAfterQuota: 35_000_000 };
  const evidence = quotaEvidence(record);
  assert.equal(evidence.balanceChangeQuota, -2_500_000);
  assert.equal(evidence.creditChangeQuota, 12_500_000);
  assert.equal(evidence.kind, "increased");
});

test("接口成功且前后额度相同只能显示待确认", () => {
  const record = upsertQuotaRecord([], { ...base, balanceQuota: 500_000 })[0];
  assert.equal(quotaEvidence(record).kind, "pending");
});

test("OpenMinds 补额回执可确认到账，余额尚未更新时不虚构补到目标值", () => {
  const [record] = upsertQuotaRecord([], { ...base, siteId: "openminds", serverCheckedIn: true,
    balanceBeforeQuota: 75.27 * 500000, balanceQuota: 75.27 * 500000,
    rewardQuota: 124.73 * 500000 }, "openminds");
  assert.equal(quotaEvidence(record).kind, "confirmed");
  assert.equal(quotaEvidence(record).balanceChangeQuota, 0);
  assert.equal(record.reportedRewardQuota, 124.73 * 500000);
  const [refreshed] = upsertQuotaRecord([record], { ...base, status: "ready", posted: false,
    balanceQuota: 200 * 500000 }, "openminds");
  assert.equal(quotaEvidence(refreshed).kind, "increased");
  assert.equal(quotaEvidence({ ...record, reportedRewardQuota: null }).kind, "pending");
  assert.equal(quotaEvidence({ ...record, serverCheckedIn: false }).kind, "pending");
});

test("重复刷新更新后值，不覆盖原始前值或接口结果", () => {
  let records = upsertQuotaRecord([], { ...base, balanceQuota: 500_000 });
  records = upsertQuotaRecord(records, { ...base, posted: false, status: "ready", balanceBeforeQuota: 500_000,
    balanceQuota: 13_000_000, timestamp: base.timestamp + 30_000 });
  assert.equal(records.length, 1);
  assert.equal(records[0].beforeQuota, 500_000);
  assert.equal(records[0].apiStatus, "success");
  assert.equal(records[0].afterQuota, 13_000_000);
  assert.equal(quotaEvidence(records[0]).kind, "increased");
});

test("旧记录只迁移已知后值，不把上一天后值推算成今天前值", () => {
  const state = normalizeState({ account, history: [
    { ...base, posted: undefined, balanceBeforeQuota: undefined },
    { ...base, posted: undefined, balanceBeforeQuota: undefined, day: "2026-11-09" }
  ] });
  assert.equal(state.quotaRecords.length, 2);
  assert.equal(state.quotaRecords[0].beforeQuota, null);
  assert.equal(state.quotaRecords[0].afterQuota, 13_000_000);
  assert.equal(state.quotaRecords[0].legacy, true);
  assert.equal(quotaEvidence(state.quotaRecords[0]).kind, "unknown");
});

test("不同账号同一天记录分开，保留零余额", () => {
  let records = upsertQuotaRecord([], { ...base, balanceBeforeQuota: 0 });
  records = upsertQuotaRecord(records, { ...base, account: { id: "102", username: "other" } });
  assert.equal(records.length, 2);
  assert.equal(records.find(record => record.account.id === "101").beforeQuota, 0);
});

test("当天已在网页端提前签到时标记已确认且不虚构签到前余额或重复轮询", () => {
  const [record] = upsertQuotaRecord([], {
    account, day: "2026-12-02", timestamp: 1796225400000,
    status: "already", posted: false, serverCheckedIn: true,
    balanceBeforeQuota: 50_000_000, balanceQuota: 50_000_000,
    rewardQuota: 12_500_000, message: "今日已签到。"
  });
  assert.equal(record.beforeQuota, null);
  assert.equal(record.afterQuota, 50_000_000);
  assert.equal(record.reportedRewardQuota, 12_500_000);
  assert.equal(quotaEvidence(record).kind, "confirmed");
});

test("KEY RUO 仅返回奖励时清除签到前的快照，后续空刷新保留已核对的余额和奖励", () => {
  const probe = { account, day: base.day, timestamp: base.timestamp, status: "ready", balanceQuota: 500_000 };
  const before = upsertQuotaRecord([], probe, "keyruo");
  const confirmed = upsertQuotaRecord(before, {
    ...probe, status: "already", serverCheckedIn: true, noBalanceFeed: true,
    balanceQuota: null, rewardQuota: 100 * 500_000
  }, "keyruo");
  assert.equal(confirmed[0].afterQuota, null);
  assert.equal(quotaEvidence(confirmed[0]).kind, "confirmed");
  const after = upsertQuotaRecord(confirmed, { ...probe, balanceQuota: 101 * 500_000 }, "keyruo");
  const [record] = upsertQuotaRecord(after, { ...probe, balanceQuota: null }, "keyruo");
  assert.equal(record.afterQuota, 101 * 500_000);
  assert.equal(record.reportedRewardQuota, 100 * 500_000);
});

test("无余额数据源的 Telegram 机器人签到由服务端回复确认后直接标为已确认，不触发余额轮询", () => {
  const [record] = upsertQuotaRecord([], {
    account: { id: "778899", username: "tg_778899" },
    day: "2026-12-11",
    timestamp: 1796977700000,
    status: "success",
    posted: false,
    serverCheckedIn: true,
    noBalanceFeed: true,
    balanceQuota: null,
    rewardQuota: 100 * 500_000,
    message: "签到成功！+100 积分（连续 1 天）"
  }, "keyruo");
  assert.equal(record.beforeQuota, null);
  assert.equal(record.afterQuota, null);
  assert.equal(record.reportedRewardQuota, 100 * 500_000);
  assert.equal(quotaEvidence(record).kind, "confirmed");
});
