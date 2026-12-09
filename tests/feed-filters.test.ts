import test from "node:test";
import assert from "node:assert/strict";

process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/test";
process.env.WALLET_ENCRYPTION_KEY ??= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const { getFeedFilterDiagnostics, getFeedFilterRejections, passesFeedFilters } = await import("../src/feed-filters.ts");

const feed = {
  chain: "SOLANA",
  completedTypes: "completed",
  completedMaxBundlerRate: 0.2,
  completedMaxBondingAgeHours: 24,
  completedMinTokenAgeHours: 0,
  completedMaxTokenAgeHours: 1,
  completedMinXMentions: 1,
  completedMaxXMentions: 10,
  completedMinMarketCap: 0,
  completedMaxMarketCap: 0,
  completedMinVolume24h: 0,
  completedMinHolderCount: 0,
  antiRugEnabled: false,
  antiRugMaxTop10HolderPercent: 20,
  antiRugMinLiquidityLockPercent: 100,
  unboundedTypes: "near_completion",
  unboundedMaxBundlerRate: 0.2,
  unboundedMaxRugRatio: 0.3,
  unboundedMinVolume24h: 20_000,
  unboundedMinTokenAgeHours: 0,
  unboundedMaxTokenAgeHours: 1,
  unboundedMinXMentions: 1,
  unboundedMaxXMentions: 10,
  unboundedMinMarketCap: 0,
  unboundedMaxMarketCap: 0,
  unboundedMinBondingCurveProgressPercent: 0,
  unboundedMinHolderCount: 0
};
const now = new Date();

test("completed candidates pass only their per-user category, age, mention, and bundler filters", () => {
  const token = {
    chain: "sol",
    tokenCreatedAt: now,
    bondingAt: now,
    xMentionCount: 1,
    marketCap: 20_000,
    rawData: { _gmgnCategories: ["completed"], bundler_trader_amount_rate: 0.2, holder_count: 120 }
  };
  assert.equal(passesFeedFilters(feed, token, "completed"), true);
  assert.equal(passesFeedFilters({ ...feed, completedTypes: "near_completion" }, token, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMaxBundlerRate: 0.1 }, token, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMinXMentions: 2 }, token, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMaxXMentions: 1 }, token, "completed"), true);
  assert.equal(passesFeedFilters({ ...feed, completedMinXMentions: 2, completedMaxXMentions: 2 }, { ...token, xMentionCount: 2 }, "completed"), true);
  assert.equal(passesFeedFilters({ ...feed, completedMaxXMentions: 0 }, token, "completed"), false);
  assert.deepEqual(getFeedFilterRejections({ ...feed, completedMaxXMentions: 0 }, token, "completed"), ["maximum X mentions"]);
  const completedMentionDiagnostics = getFeedFilterDiagnostics({ ...feed, completedMaxXMentions: 0 }, token, "completed", now);
  assert.equal(completedMentionDiagnostics.find((item) => item.name === "Maximum X mentions")?.status, "fail");
  assert.equal(passesFeedFilters({ ...feed, completedMinMarketCap: 20_001 }, token, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMinMarketCap: 20_000 }, token, "completed"), true);
  assert.equal(passesFeedFilters({ ...feed, completedMinMarketCap: 1 }, { ...token, marketCap: undefined }, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMinMarketCap: 0 }, { ...token, marketCap: undefined }, "completed"), true);
  assert.equal(passesFeedFilters({ ...feed, completedMaxMarketCap: 20_000 }, token, "completed"), true);
  assert.equal(passesFeedFilters({ ...feed, completedMaxMarketCap: 19_999 }, token, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMaxMarketCap: 20_000 }, { ...token, marketCap: undefined }, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMaxMarketCap: 0 }, { ...token, marketCap: undefined }, "completed"), true);
  assert.equal(passesFeedFilters({ ...feed, completedMinVolume24h: 20_000 }, { ...token, volume24h: 20_000 }, "completed"), true);
  assert.equal(passesFeedFilters({ ...feed, completedMinVolume24h: 20_001 }, { ...token, volume24h: 20_000 }, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMinVolume24h: 1 }, { ...token, volume24h: undefined }, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMinVolume24h: 15 }, { ...token, jumlah_volume: 10, volume24h: 20_000 }, "completed"), false);
  assert.deepEqual(getFeedFilterRejections({ ...feed, completedMinVolume24h: 20_001 }, { ...token, volume24h: 20_000 }, "completed"), ["minimum 24h volume"]);
  const completedVolumeDiagnostics = getFeedFilterDiagnostics({ ...feed, completedMinVolume24h: 20_001 }, { ...token, volume24h: 20_000 }, "completed", now);
  assert.equal(completedVolumeDiagnostics.find((item) => item.name === "Minimum 24h volume")?.status, "fail");
  assert.deepEqual(getFeedFilterRejections({ ...feed, completedMaxMarketCap: 19_999 }, token, "completed"), ["maximum market cap"]);
  const completedMarketCapDiagnostics = getFeedFilterDiagnostics({ ...feed, completedMaxMarketCap: 19_999 }, token, "completed", now);
  assert.equal(completedMarketCapDiagnostics.find((item) => item.name === "Maximum market cap")?.status, "fail");
  assert.equal(passesFeedFilters({ ...feed, completedMinHolderCount: 120 }, token, "completed"), true);
  assert.equal(passesFeedFilters({ ...feed, completedMinHolderCount: 121 }, token, "completed"), false);
  assert.deepEqual(getFeedFilterRejections({ ...feed, completedMinHolderCount: 121 }, token, "completed"), ["minimum holder count"]);
  const diagnostics = getFeedFilterDiagnostics({ ...feed, completedMinHolderCount: 121 }, token, "completed", now);
  assert.equal(diagnostics.find((item) => item.name === "Minimum holders")?.status, "fail");
  assert.equal(diagnostics.find((item) => item.name === "Candidate limit")?.status, "info");
  const legacyStonkConfig = getFeedFilterDiagnostics({ ...feed, chain: "STONK" }, token, "completed", now);
  assert.equal(legacyStonkConfig.find((item) => item.name === "Feed source")?.status, "pass");
  assert.equal(legacyStonkConfig.find((item) => item.name === "Minimum token age")?.status, "pass");
  assert.equal(passesFeedFilters({ ...feed, completedMinHolderCount: 1 }, { ...token, rawData: { _gmgnCategories: ["completed"] } }, "completed"), false);
  const thirtyMinutesOld = new Date(Date.now() - 30 * 60 * 1000);
  assert.equal(passesFeedFilters({ ...feed, completedMinTokenAgeHours: 0.5 }, { ...token, tokenCreatedAt: thirtyMinutesOld, bondingAt: now }, "completed"), true);
  assert.equal(passesFeedFilters({ ...feed, completedMinTokenAgeHours: 0.5 }, { ...token, tokenCreatedAt: now, bondingAt: thirtyMinutesOld }, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMinTokenAgeHours: 0.75 }, { ...token, tokenCreatedAt: thirtyMinutesOld }, "completed"), false);
});

test("unbounded candidates pass only their per-user category and risk/volume filters", () => {
  const token = {
    chain: "sol",
    tokenCreatedAt: now,
    xMentionCount: 1,
    volume24h: 20_000,
    marketCap: 20_000,
    progress: 0.25,
    rugRatio: 0.3,
    rawData: { _gmgnCategories: ["near_completion"], bundler_trader_amount_rate: 0.2, holder_count: "80" }
  };
  assert.equal(passesFeedFilters(feed, token, "unbounded"), true);
  assert.equal(passesFeedFilters({ ...feed, unboundedMaxXMentions: 1 }, token, "unbounded"), true);
  assert.equal(passesFeedFilters({ ...feed, unboundedMaxXMentions: 0 }, token, "unbounded"), false);
  assert.deepEqual(getFeedFilterRejections({ ...feed, unboundedMaxXMentions: 0 }, token, "unbounded"), ["maximum X mentions"]);
  assert.equal(passesFeedFilters({ ...feed, unboundedTypes: "new_creation" }, token, "unbounded"), false);
  assert.equal(passesFeedFilters({ ...feed, unboundedMaxRugRatio: 0.2 }, token, "unbounded"), false);
  assert.equal(passesFeedFilters({ ...feed, unboundedMinVolume24h: 20_001 }, token, "unbounded"), false);
  assert.equal(passesFeedFilters({ ...feed, unboundedMinMarketCap: 20_001 }, token, "unbounded"), false);
  assert.equal(passesFeedFilters({ ...feed, unboundedMinMarketCap: 20_000 }, token, "unbounded"), true);
  assert.equal(passesFeedFilters({ ...feed, unboundedMinMarketCap: 1 }, { ...token, marketCap: undefined }, "unbounded"), false);
  assert.equal(passesFeedFilters({ ...feed, unboundedMaxMarketCap: 20_000 }, token, "unbounded"), true);
  assert.equal(passesFeedFilters({ ...feed, unboundedMaxMarketCap: 19_999 }, token, "unbounded"), false);
  assert.equal(passesFeedFilters({ ...feed, unboundedMaxMarketCap: 20_000 }, { ...token, marketCap: undefined }, "unbounded"), false);
  assert.equal(passesFeedFilters({ ...feed, unboundedMaxMarketCap: 0 }, { ...token, marketCap: undefined }, "unbounded"), true);
  assert.deepEqual(getFeedFilterRejections({ ...feed, unboundedMaxMarketCap: 19_999 }, token, "unbounded"), ["maximum market cap"]);
  assert.equal(passesFeedFilters({ ...feed, unboundedMinBondingCurveProgressPercent: 25 }, token, "unbounded"), true);
  assert.equal(passesFeedFilters({ ...feed, unboundedMinBondingCurveProgressPercent: 25.1 }, token, "unbounded"), false);
  assert.equal(passesFeedFilters({ ...feed, unboundedMinHolderCount: 80 }, token, "unbounded"), true);
  assert.equal(passesFeedFilters({ ...feed, unboundedMinHolderCount: 81 }, token, "unbounded"), false);
  assert.equal(passesFeedFilters({ ...feed, unboundedMinHolderCount: 1 }, { ...token, rawData: { _gmgnCategories: ["near_completion"] } }, "unbounded"), false);
  const completedToken = {
    ...token,
    bondingAt: now,
    rawData: { _gmgnCategories: ["completed"], bundler_trader_amount_rate: 0.2 }
  };
  assert.equal(passesFeedFilters({ ...feed, unboundedMinBondingCurveProgressPercent: 25.1 }, completedToken, "completed"), true);
  assert.equal(passesFeedFilters({ ...feed, unboundedMinBondingCurveProgressPercent: 1 }, { ...token, progress: undefined }, "unbounded"), false);
  const thirtyMinutesOld = new Date(Date.now() - 30 * 60 * 1000);
  assert.equal(passesFeedFilters({ ...feed, unboundedMinTokenAgeHours: 0.5 }, { ...token, tokenCreatedAt: thirtyMinutesOld }, "unbounded"), true);
  assert.equal(passesFeedFilters({ ...feed, unboundedMinTokenAgeHours: 0.75 }, { ...token, tokenCreatedAt: thirtyMinutesOld }, "unbounded"), false);
  const diagnostics = getFeedFilterDiagnostics({ ...feed, unboundedMinVolume24h: 20_001 }, token, "unbounded", now);
  assert.equal(diagnostics.find((item) => item.name === "Minimum 24h volume")?.status, "fail");
  assert.equal(diagnostics.some((item) => item.name === "Maximum rug ratio"), true);
  assert.equal(diagnostics.some((item) => item.name === "Minimum bonding progress"), true);
});

test("Stonk graduated candidates use the same per-user Completed filters as other Solana launchpads", () => {
  const candidate = {
    chain: "sol",
    launchpad: "stonkfun",
    tokenCreatedAt: new Date(Date.now() - 30 * 60 * 1000),
    xMentionCount: 2,
    volume24h: 50_000,
    marketCap: 20_000,
    rawData: { holder_count: 100 }
  };
  const completedCandidate = {
    ...candidate,
    bondingAt: new Date(),
    rawData: { _gmgnCategories: ["completed"], holder_count: 100 }
  };
  assert.equal(passesFeedFilters({ ...feed, completedMinVolume24h: 50_000 }, completedCandidate, "completed"), true);
  assert.equal(passesFeedFilters({ ...feed, completedMinVolume24h: 50_001 }, completedCandidate, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMinTokenAgeHours: 0.75 }, completedCandidate, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMinHolderCount: 101 }, completedCandidate, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMinXMentions: 3 }, completedCandidate, "completed"), false);
  assert.equal(passesFeedFilters({ ...feed, completedMinMarketCap: 20_001 }, completedCandidate, "completed"), false);
});

test("Anti-Rug is informational in feeds and is not part of feed inclusion filters", () => {
  const token = {
    chain: "sol",
    tokenCreatedAt: now,
    bondingAt: now,
    xMentionCount: 1,
    rawData: {}
  };
  const enabled = { ...feed, antiRugEnabled: true, unboundedMinVolume24h: 0 };
  assert.equal(getFeedFilterRejections(enabled, token, "completed").length, 0);
  assert.equal(getFeedFilterDiagnostics(enabled, token, "completed", now).find((item) => item.name === "Anti-Rug")?.status, "info");
  assert.equal(getFeedFilterRejections(feed, token, "completed").length, 0);
  assert.equal(getFeedFilterRejections(enabled, { ...token, progress: 0.5 }, "unbounded").includes("anti-rug"), false);
  const stonkCandidate = { ...token, chain: "sol", launchpad: "stonkfun", progress: 0.5 };
  assert.equal(getFeedFilterRejections(enabled, stonkCandidate, "unbounded").length, 0);
});
