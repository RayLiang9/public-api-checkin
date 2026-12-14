import test from "node:test";
import assert from "node:assert/strict";
import { describeCredit } from "../popup/quota-view.js";
import { upsertQuotaRecord } from "../lib/quota-ledger.js";

test("贾维斯只计连签时提示上限，余额不可用时仍展示已确认的奖励", () => {
  const base = { account: { id: "42" }, day: "2026-12-02", status: "success", posted: true,
    serverCheckedIn: true, balanceBeforeQuota: 5_125_000 };
  const [capped] = upsertQuotaRecord([], { ...base, rewardQuota: 0, balanceQuota: base.balanceBeforeQuota }, "jarvis");
  assert.equal(describeCredit(capped).kind, "confirmed");
  assert.match(describeCredit(capped).detail, /上限/);
  const [paid] = upsertQuotaRecord([], { ...base, rewardQuota: 7_750_000 }, "jarvis");
  const credit = describeCredit(paid);
  assert.equal(credit.kind, "confirmed");
  assert.match(credit.detail, /\+\$15\.50/);
  assert.equal(credit.change, null);
});

test("网页端提前签到记录在弹窗摘要中展示为今日已完成签到及奖励额度", () => {
  const [record] = upsertQuotaRecord([], {
    account: { id: "101", username: "demo_user" },
    day: "2026-12-02",
    timestamp: Date.parse("2026-12-02T15:30:00Z"),
    status: "already",
    posted: false,
    serverCheckedIn: true,
    balanceQuota: 50_000_000,
    rewardQuota: 12_500_000,
    message: "今日已签到。"
  });
  const credit = describeCredit(record);
  assert.equal(credit.kind, "confirmed");
  assert.equal(credit.title, "今日已完成签到");
  assert.match(credit.detail, /\+\$25\.00/);

  const cnyCredit = describeCredit({ ...record, reportedRewardQuota: 50_000_000 }, "CNY");
  assert.equal(cnyCredit.kind, "confirmed");
  assert.match(cnyCredit.detail, /\+¥100\.00/);
});
