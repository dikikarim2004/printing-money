import test from "node:test";
import assert from "node:assert/strict";

process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/test";
process.env.WALLET_ENCRYPTION_KEY ??= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const { formatScreeningProgress, formatScreeningProgressMessage, formatScreeningStatus } = await import("../src/screening-status.ts");

const feed = {
  chain: "SOLANA",
  completedTypes: "completed",
  completedLimit: 80,
  completedMaxBundlerRate: 0.2,
  completedMaxBondingAgeHours: 24,
  completedMinTokenAgeHours: 0,
  completedMaxTokenAgeHours: 24,
  completedMinXMentions: 0,
  completedMaxXMentions: 100,
  completedMinMarketCap: 0,
  completedMaxMarketCap: 0,
  completedMinVolume24h: 0,
  completedMinHolderCount: 0,
  antiRugEnabled: false,
  antiRugMaxTop10HolderPercent: 20,
  antiRugMinLiquidityLockPercent: 100,
  unboundedTypes: "near_completion",
  unboundedLimit: 80,
  unboundedMaxBundlerRate: 0.2,
  unboundedMaxRugRatio: 0.3,
  unboundedMinVolume24h: 20_000,
  unboundedMinTokenAgeHours: 0,
  unboundedMaxTokenAgeHours: 24,
  unboundedMinXMentions: 0,
  unboundedMaxXMentions: 100,
  unboundedMinMarketCap: 0,
  unboundedMaxMarketCap: 0,
  unboundedMinBondingCurveProgressPercent: 0,
  unboundedMinHolderCount: 0
};

test("screening status reports per-user feed decisions, stage, platform, and WIB completion time", () => {
  const now = new Date("2026-12-09T07:50:19.699Z");
  const messages = formatScreeningStatus({
    completedAt: now,
    entries: [
      {
        address: "pump-mint",
        name: "Pump Token",
        symbol: "PUMP",
        chain: "sol",
        launchpad: "Pump.fun",
        stage: "completed",
        outcome: "passed-screening",
        tokenCreatedAt: now,
        bondingAt: now,
        volume24h: 50_000,
        xMentionCount: 2,
        rawData: { _gmgnCategories: ["completed"] },
        filterResultsByUser: { "123": [], "456": ["minimum 24h volume"] }
      },
      {
        address: "stonk-mint",
        name: "Stonk Token",
        symbol: "STONK",
        chain: "sol",
        launchpad: "stonkfun",
        stage: "unbounded",
        outcome: "security-rejected",
        details: ["active mint authority"],
        tokenCreatedAt: now,
        volume24h: 1,
        rawData: {}
      }
    ]
  }, feed, 123);
  const message = messages.join("\n");
  assert.match(message, /Completed: 1 \| Unbounded: 1/);
  assert.match(message, /Pump\.fun \| Pump Token \(PUMP\) — Lolos filter feed/);
  assert.match(message, /Stonk\.fun \| Stonk Token \(STONK\) — Ditolak pemeriksaan keamanan: active mint authority/);
  assert.match(message, /14\.50\.19 WIB/);

  const otherUserMessage = formatScreeningStatus({
    completedAt: now,
    entries: [{
      address: "pump-mint",
      symbol: "PUMP",
      chain: "sol",
      launchpad: "Pump.fun",
      stage: "completed",
      outcome: "passed-screening",
      tokenCreatedAt: now,
      bondingAt: now,
      volume24h: 50_000,
      xMentionCount: 2,
      rawData: {},
      filterResultsByUser: { "456": ["minimum 24h volume"] }
    }]
  }, feed, 456).join("\n");
  assert.match(otherUserMessage, /Tidak lolos filter: volume 24 jam di bawah batas minimum/);
});

test("screening status splits long candidate lists below Telegram's message limit", () => {
  const now = new Date();
  const messages = formatScreeningStatus({
    completedAt: now,
    entries: Array.from({ length: 10 }, (_, index) => ({
      address: `mint-${index}`,
      name: `A token with a deliberately long status label ${index}`,
      symbol: `TOKEN${index}`,
      chain: "sol",
      launchpad: "Pump.fun",
      stage: "unbounded" as const,
      outcome: "passed-screening" as const,
      tokenCreatedAt: now,
      volume24h: 50_000,
      xMentionCount: 2,
      rawData: {}
    }))
  }, feed, 123, 350);
  assert.ok(messages.length > 1);
  assert.ok(messages.every((message) => message.length <= 350));
});

test("screening progress reports the active phase, processed counts, and latest per-user filter results", () => {
  const now = new Date();
  const message = formatScreeningProgress({
    startedAt: now,
    updatedAt: now,
    phase: "processing-completed",
    completedTotal: 3,
    completedProcessed: 1,
    unboundedProcessed: 0,
    entries: [{
      address: "pump-mint",
      symbol: "PUMP",
      chain: "sol",
      launchpad: "Pump.fun",
      stage: "completed",
      outcome: "passed-screening",
      tokenCreatedAt: now,
      bondingAt: now,
      rawData: {},
      filterResultsByUser: { "123": [] }
    }]
  }, feed, 123).join("\n");
  assert.match(message, /Screening sedang berjalan/);
  assert.match(message, /Memeriksa kandidat Completed/);
  assert.match(message, /Completed diproses: 1\/3/);
  assert.match(message, /Pump\.fun \| PUMP — Lolos filter feed/);
});

test("live screening progress is a single concise message with the latest candidate", () => {
  const now = new Date();
  const message = formatScreeningProgressMessage({
    startedAt: now,
    updatedAt: now,
    phase: "processing-unbounded",
    completedTotal: 4,
    completedProcessed: 4,
    unboundedTotal: 3,
    unboundedProcessed: 2,
    entries: [
      {
        address: "older-mint",
        symbol: "OLDER",
        chain: "sol",
        launchpad: "Pump.fun",
        stage: "completed",
        outcome: "passed-screening",
        tokenCreatedAt: now,
        rawData: {}
      },
      {
        address: "latest-mint",
        symbol: "LATEST",
        chain: "sol",
        launchpad: "stonkfun",
        stage: "unbounded",
        outcome: "passed-screening",
        tokenCreatedAt: now,
        rawData: {}
      }
    ]
  }, feed, 123);
  assert.match(message, /Memeriksa kandidat Unbounded/);
  assert.match(message, /Completed diproses: 4\/4/);
  assert.match(message, /UNBOUNDED \| Stonk\.fun \| LATEST/);
});
