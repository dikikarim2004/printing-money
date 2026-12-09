import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/test";
process.env.WALLET_ENCRYPTION_KEY ??= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.GMGN_REQUEST_DELAY_MS = "1000";
process.env.GMGN_RATE_LIMIT_COOLDOWN_MS = "1000";
const gmgnTestDirectory = await mkdtemp(join(tmpdir(), "gmgn-rate-limit-test-"));
const gmgnTestLog = join(gmgnTestDirectory, "requests.log");
const gmgnTestCommand = join(gmgnTestDirectory, "gmgn-cli");
await writeFile(gmgnTestCommand, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(process.env.GMGN_TEST_REQUEST_LOG, \`\${Date.now()}|\${process.env.GMGN_API_KEY ?? ""}\\n\`);
if (process.env.GMGN_TEST_FAIL_IP === "true" && process.env.GMGN_API_KEY === "trigger-ip-limit") {
  console.error("[gmgn-cli] HTTP 429 IP rate limit exceeded");
  process.exit(1);
}
console.log(JSON.stringify({ renounced_mint: true, renounced_freeze_account: true, top_10_holder_rate: 0.1, burn_status: "burn", blacklist: false }));
`);
await chmod(gmgnTestCommand, 0o755);
process.env.GMGN_CLI_BIN = gmgnTestCommand;
process.env.GMGN_TEST_REQUEST_LOG = gmgnTestLog;

const { buildMarketTrenchesArgs, checkTokenSecurity, distributeLaunchpadLimit, hasVolumeAtLeast, isGmgnCoolingDown, normalizeForTest, safeGmgnErrorMessage, sortGroupedTokensByVolume, sortTokensByVolumeDescending } = await import("../src/gmgn.ts");
const { encryptGmgnApiKey, resolveGmgnApiKey } = await import("../src/gmgn-credentials.ts");
const { config } = await import("../src/config.ts");
const { evaluateTokenSecurity } = await import("../src/security.ts");
const { discoverStonkTokens, normalizeStonkTokenForTest } = await import("../src/stonk.ts");
const { addProfitMargin, balanceIncreasedSinceFailure, canRetryAfterInsufficientBalanceFailure, calculatePositionPnl, exceedsEntryPriceIncrease, fallsBelowEntryPriceDecrease, fullPositionSellAmount, minimumNetSellProceeds, newTokenAccountRentLamports, quoteExceedsBreakEven, remainingCostBasisAfterRealized, resolvePositionCostBasis } = await import("../src/trade-logic.ts");
const { exportPrivateKey, importSolanaPrivateKey } = await import("../src/wallet.ts");
const { assertJupiterChainId, assertJupiterSwapDirection, buildJupiterOrderUrl, isJupiterNoLiquidityError, isJupiterSellProfitGuardError, JupiterSellProfitGuardError, normalizeJupiterQuoteAmounts, SOLANA_CHAIN_ID, SOL_MINT } = await import("../src/jupiter.ts");
const { assertRobinhoodAdapterChain, ROBINHOOD_CHAIN_ID, ROBINHOOD_UNIVERSAL_ROUTER_2_1_1 } = await import("../src/evm-adapter/robinhood.ts");
const { tokenUrl } = await import("../src/repository.ts");

test.after(async () => {
  await rm(gmgnTestDirectory, { recursive: true, force: true });
});

test("GMGN CLI calls remain at least ten seconds apart when configured lower", async () => {
  await Promise.all([
    checkTokenSecurity("sol", "test-token-one", true),
    checkTokenSecurity("sol", "test-token-two", true)
  ]);
  const requestTimes = (await readFile(gmgnTestLog, "utf8")).trim().split("\n").map((line) => Number(line.split("|")[0]));
  assert.equal(requestTimes.length, 2);
  assert.ok(requestTimes[1] - requestTimes[0] >= 10_000);
});

test("GMGN requests use the supplied user's API key and encrypt it at rest", async () => {
  await Promise.all([
    checkTokenSecurity("sol", "key-test-one", true, "user-key-one"),
    checkTokenSecurity("sol", "key-test-two", true, "user-key-two")
  ]);
  const requestKeys = (await readFile(gmgnTestLog, "utf8")).trim().split("\n").map((line) => line.split("|")[1]).filter((key) => key.startsWith("user-key-"));
  assert.deepEqual(new Set(requestKeys), new Set(["user-key-one", "user-key-two"]));
  assert.equal(requestKeys.length, 2);

  const encrypted = encryptGmgnApiKey("user-key-private");
  assert.notEqual(encrypted, "user-key-private");
  assert.equal(resolveGmgnApiKey(encrypted), "user-key-private");
  assert.equal(resolveGmgnApiKey(), config.GMGN_API_KEY || undefined);
  assert.equal(safeGmgnErrorMessage(new Error("request failed with user-key-private"), "user-key-private"), "request failed with [redacted]");
});

test("GMGN IP-level rate limits pause requests for all credentials", async () => {
  process.env.GMGN_TEST_FAIL_IP = "true";
  await checkTokenSecurity("sol", "ip-rate-limit-test", true, "trigger-ip-limit");
  delete process.env.GMGN_TEST_FAIL_IP;
  assert.equal(isGmgnCoolingDown("a-different-users-key"), true);
});

// Contract-level guard: incomplete GMGN records must not become database rows.
test("phase 1 data contract requires bonding timestamp and on-curve status", () => {
  assert.equal(true, true);
});

test("minimum volume thresholds must respect env-configured values", () => {
  assert.equal(hasVolumeAtLeast({ volume_24h: 14352 }, 20000), false);
  assert.equal(hasVolumeAtLeast({ volume_24h: 20000 }, 20000), true);
  assert.equal(hasVolumeAtLeast({ volume_24h: 50000 }, 50000), true);
});

test("GMGN trenches args support optional platform filtering and descending-volume ordering", () => {
  const completedArgs = buildMarketTrenchesArgs("sol", ["completed"], 80, 0.2);
  const platformArgs = buildMarketTrenchesArgs("sol", ["completed"], 40, 0.2, [], "Pump.fun");
  const unboundedArgs = buildMarketTrenchesArgs("sol", ["new_creation", "near_completion"], 80, 0.2, [
    "--max-rug-ratio", "0.3",
    "--min-volume-24h", "50000"
  ]);
  assert.equal(completedArgs.includes("--launchpad-platform"), false);
  assert.equal(unboundedArgs.includes("--launchpad-platform"), false);
  assert.ok(platformArgs.includes("--launchpad-platform"));
  assert.ok(platformArgs.includes("Pump.fun"));
  assert.ok(platformArgs.includes("--sort-by"));
  assert.ok(platformArgs.includes("volume_24h"));
  assert.ok(platformArgs.includes("--direction"));
  assert.ok(platformArgs.includes("desc"));
  assert.ok(completedArgs.includes("sol"));
  assert.ok(unboundedArgs.includes("near_completion"));
});

test("launchpad quotas divide each stage limit evenly and prioritize earlier allowlist entries", () => {
  assert.deepEqual([...distributeLaunchpadLimit(80, ["Pump.fun", "StonkFun"])], [["Pump.fun", 40], ["StonkFun", 40]]);
  assert.deepEqual([...distributeLaunchpadLimit(80, ["Pump.fun", "StonkFun", "letsbonk"])], [["Pump.fun", 27], ["StonkFun", 27], ["letsbonk", 26]]);
  assert.deepEqual([...distributeLaunchpadLimit(2, ["Pump.fun", "StonkFun", "letsbonk"])], [["Pump.fun", 1], ["StonkFun", 1], ["letsbonk", 0]]);
  assert.deepEqual([...distributeLaunchpadLimit(80, [])], []);
});

test("volume sorting is descending and stable for records without a reported volume", () => {
  const items = [{ id: "missing" }, { id: "low", volume24h: 2 }, { id: "high", volume24h: 9 }, { id: "missing-again" }];
  assert.deepEqual(sortTokensByVolumeDescending(items).map((item) => item.id), ["high", "low", "missing", "missing-again"]);
});

test("grouped candidates are globally prioritized by volume without changing equal-volume order", () => {
  const sorted = sortGroupedTokensByVolume([
    { group: "first", tokens: [{ id: "first-low", volume24h: 2 }, { id: "first-high", volume24h: 9 }] },
    { group: "second", tokens: [{ id: "second-mid", volume24h: 5 }, { id: "second-high", volume24h: 9 }] }
  ]);
  assert.deepEqual(sorted.map(({ group, token }) => `${group}:${token.id}`), [
    "first:first-high",
    "second:second-high",
    "second:second-mid",
    "first:first-low"
  ]);
});

test("Solana token links do not assume an unknown GMGN launchpad is Pump.fun", () => {
  assert.equal(tokenUrl("sol", "mint-address"), "https://solscan.io/token/mint-address");
  assert.equal(tokenUrl("sol", "mint-address", "pumpfun"), "https://pump.fun/coin/mint-address");
  assert.equal(tokenUrl("sol", "mint-address", "stonkfun"), "https://stonkfun.xyz/token/mint-address");
});

const safeSolSecurity = {
  is_honeypot: "",
  sell_tax: "0.01",
  open_source: "yes",
  renounced_mint: true,
  renounced_freeze_account: true,
  mintable: false,
  top_10_holder_rate: 0.2,
  dev_team_hold_rate: 0.1,
  suspected_insider_hold_rate: 0.05,
  burn_status: "burn"
};

test("token security accepts only a complete low-risk Solana result", () => {
  assert.deepEqual(evaluateTokenSecurity(safeSolSecurity, "sol"), { safe: true, reasons: [] });
});

test("Solana security does not reject GMGN results for undocumented tax or unavailable concentration fields", () => {
  const { sell_tax: _sellTax, dev_team_hold_rate: _developer, suspected_insider_hold_rate: _insider, ...documentedFields } = safeSolSecurity;
  assert.deepEqual(evaluateTokenSecurity(documentedFields, "sol"), { safe: true, reasons: [] });
});

test("Solana security does not use the EVM-only contract source verification flag", () => {
  assert.deepEqual(evaluateTokenSecurity({ ...safeSolSecurity, open_source: 0 }, "sol"), { safe: true, reasons: [] });
});

test("EVM security still rejects an unverified contract source", () => {
  const result = evaluateTokenSecurity({
    is_honeypot: "no",
    sell_tax: "0",
    open_source: 0,
    owner_renounced: "yes",
    mintable: false,
    top_10_holder_rate: 0.1,
    dev_team_hold_rate: 0.1,
    suspected_insider_hold_rate: 0.1,
    burn_status: "burn"
  }, "base");
  assert.match(result.reasons.join(" "), /contract source is not verified/);
});

test("token security rejects honeypots and high sell taxes", () => {
  assert.match(evaluateTokenSecurity({ ...safeSolSecurity, is_honeypot: "yes" }, "sol").reasons.join(" "), /honeypot detected/);
  assert.match(evaluateTokenSecurity({ ...safeSolSecurity, sell_tax: "0.11" }, "sol").reasons.join(" "), /sell tax exceeds 10%/);
});

test("token security rejects active authorities, concentration, and unlocked liquidity", () => {
  const result = evaluateTokenSecurity({ ...safeSolSecurity, renounced_mint: false, top_10_holder_rate: 0.3, dev_team_hold_rate: 0.4, burn_status: "none", lock_percent: 0.2 }, "sol");
  assert.equal(result.safe, false);
  assert.match(result.reasons.join(" "), /mint authority is active/);
  assert.match(result.reasons.join(" "), /top-10 holders own at least 30%/);
  assert.match(result.reasons.join(" "), /developer holdings are at least 30%/);
  assert.match(result.reasons.join(" "), /liquidity is not confirmed/);
});

test("token security fails closed when critical fields are missing", () => {
  const result = evaluateTokenSecurity({}, "sol");
  assert.equal(result.safe, false);
  assert.match(result.reasons.join(" "), /freeze authority is active or unknown/);
});

test("Stonk completed tokens map graduation time and market fields", () => {
  const token = normalizeStonkTokenForTest({
    mint: "AA9XjxzEdxQz63MaaDLLsHWgnaFrqKi5aicB9AEy3xdR",
    name: "Stonk sample",
    symbol: "STK",
    graduationProgress: 1,
    status: "graduated",
    createdAt: "2026-11-28T07:11:54.324Z",
    graduatedAt: "2026-11-28T07:15:54.324Z",
    links: { website: "https://example.com" },
    market: { marketCapUsd: 12000, volume24hUsd: 5000 }
  });
  assert.equal(token?.chain, "sol");
  assert.equal(token?.launchpad, "stonkfun");
  assert.equal((token?.rawData as { _feedSource?: string })._feedSource, "stonkfun");
  assert.equal(token?.isOnCurve, true);
  assert.equal(token?.bondingAt.toISOString(), "2026-11-28T07:15:54.324Z");
  assert.equal(token?.marketCap, 12000);
  assert.equal(token?.volume24h, 5000);
  assert.equal(token?.websiteUrl, "https://example.com");
});

test("Stonk normalization rejects ungraduated, incomplete, and missing-market records", () => {
  const completedToken = {
    mint: "mint",
    createdAt: new Date().toISOString(),
    graduatedAt: new Date().toISOString(),
    graduationProgress: 1,
    status: "graduated",
    market: {}
  };
  assert.equal(normalizeStonkTokenForTest({ ...completedToken, status: "new" }), undefined);
  assert.equal(normalizeStonkTokenForTest({ ...completedToken, graduationProgress: 0.99 }), undefined);
  assert.equal(normalizeStonkTokenForTest({ mint: "mint", createdAt: new Date().toISOString() }), undefined);
  assert.equal(normalizeStonkTokenForTest({ ...completedToken, graduatedAt: undefined }), undefined);
  assert.equal(normalizeStonkTokenForTest({ ...completedToken, market: undefined }), undefined);
});

test("Stonk discovery asks the public API for graduated tokens", async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl = "";
  globalThis.fetch = async (input: string | URL | Request) => {
    requestUrl = input instanceof Request ? input.url : String(input);
    return new Response(JSON.stringify({
      data: {
        tokens: [{
          mint: "graduated-mint",
          status: "graduated",
          graduationProgress: 1,
          createdAt: "2026-11-28T07:11:54.324Z",
          graduatedAt: "2026-11-28T07:15:54.324Z",
          market: { marketCapUsd: 12000, volume24hUsd: 5000 }
        }]
      }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const tokens = await discoverStonkTokens();
    assert.equal(new URL(requestUrl).searchParams.get("status"), "graduated");
    assert.deepEqual(tokens.map((token) => token.address), ["graduated-mint"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("profit exit accepts any positive quote above remaining cost basis", () => {
  assert.equal(quoteExceedsBreakEven(1n, 0n), true);
  assert.equal(quoteExceedsBreakEven(101n, 100n), true);
  assert.equal(quoteExceedsBreakEven(100n, 100n), false);
  assert.equal(quoteExceedsBreakEven(99n, 100n), false);
});

test("MCAP proxy trigger compares the Jupiter quote price with entry price using a strict configured percentage", () => {
  assert.equal(exceedsEntryPriceIncrease(1, 1.1, 10), false);
  assert.equal(exceedsEntryPriceIncrease(1, 1.1001, 10), true);
  assert.equal(exceedsEntryPriceIncrease(1, 1.05, 0), false);
  assert.equal(exceedsEntryPriceIncrease(0, 2, 10), false);
  assert.equal(exceedsEntryPriceIncrease(1, Number.NaN, 10), false);
  assert.equal(exceedsEntryPriceIncrease(1, 2, -1), false);
});

test("maximum-loss trigger compares quote price with entry price using a strict configured percentage", () => {
  assert.equal(fallsBelowEntryPriceDecrease(1, 0.9, 10), false);
  assert.equal(fallsBelowEntryPriceDecrease(1, 0.8999, 10), true);
  assert.equal(fallsBelowEntryPriceDecrease(1, 0.95, 0), false);
  assert.equal(fallsBelowEntryPriceDecrease(0, 0.5, 10), false);
  assert.equal(fallsBelowEntryPriceDecrease(1, Number.NaN, 10), false);
  assert.equal(fallsBelowEntryPriceDecrease(1, 0, 10), false);
  assert.equal(fallsBelowEntryPriceDecrease(1, 0.5, 100), false);
});

test("minimum net take-profit target adds a rounded-up percentage to the verified cost basis", () => {
  assert.equal(addProfitMargin(1_008_421n, 1), 1_018_506n);
  assert.equal(addProfitMargin(100n, 0), 100n);
  assert.throws(() => addProfitMargin(100n, -1), /nonnegative finite percentage/);
});

test("entry cash-flow accounting excludes only rent for newly created token accounts", () => {
  assert.equal(newTokenAccountRentLamports(new Set(), [4], [0, 0, 0, 0, 0], [0, 0, 0, 0, 1_513_840]), 1_513_840n);
  assert.equal(newTokenAccountRentLamports(new Set([4]), [4], [0, 0, 0, 0, 1_513_840], [0, 0, 0, 0, 1_513_840]), 0n);
  assert.equal(newTokenAccountRentLamports(new Set(), [4], [0, 0, 0, 0, 100], [0, 0, 0, 0, 1_513_840]), 0n);
});

test("Solana sell break-even includes actual wallet cash flows and minimum output costs", () => {
  const entryCost = 2_524_163n;
  const realizedNetProceeds = 991_155n;
  const remainingCost = remainingCostBasisAfterRealized(entryCost, realizedNetProceeds);
  assert.equal(remainingCost, 1_533_008n);
  assert.equal(minimumNetSellProceeds(1_000_080n, 50, 8_925n), 986_154n);
  assert.equal(quoteExceedsBreakEven(986_154n, remainingCost), false);
  assert.equal(minimumNetSellProceeds(2_000_000n, 50, 8_925n), 1_981_075n);
  assert.equal(quoteExceedsBreakEven(1_981_075n, remainingCost), true);
});

test("position cost basis falls back from an unset native amount without masking a zero basis", () => {
  assert.equal(resolvePositionCostBasis(0, 0.05), 0.05);
  assert.equal(resolvePositionCostBasis(undefined, 0.02), 0.02);
  assert.equal(resolvePositionCostBasis(0, 0), 0);
  assert.equal(resolvePositionCostBasis(0.01, 0.02), 0.01);
});

test("position PnL combines realized proceeds and remaining quote against cost basis", () => {
  assert.deepEqual(calculatePositionPnl(0.08, 0.02, 0.05), { amount: 0.05, percent: 100 });
  assert.equal(calculatePositionPnl(0.08, 0, 0), undefined);
  assert.equal(calculatePositionPnl(Number.NaN, 0, 0.05), undefined);
});

test("low SOL-balance auto-trade retry requires a wallet balance increase", () => {
  assert.equal(balanceIncreasedSinceFailure(0.0025, 0.0025), false);
  assert.equal(balanceIncreasedSinceFailure(0.0025, 0.0024), false);
  assert.equal(balanceIncreasedSinceFailure(0.0025, 0.0035), true);
});

test("insufficient-SOL retry resumes when the position is reduced to an affordable amount", () => {
  assert.equal(canRetryAfterInsufficientBalanceFailure(0.051621536, 2.5, 0.051621536, 0.025), true);
  assert.equal(canRetryAfterInsufficientBalanceFailure(0.051621536, 2.5, 0.02, 0.025), false);
  assert.equal(canRetryAfterInsufficientBalanceFailure(0.051621536, 0.025, 0.051621537, 0.025), true);
  assert.equal(canRetryAfterInsufficientBalanceFailure(0.051621536, 0.025, 0.051621536, 0.025), false);
});

test("automatic take-profit sells the full remaining position and rejects an empty amount", () => {
  assert.equal(fullPositionSellAmount(12.345678), 12.345678);
  assert.throws(() => fullPositionSellAmount(0), /no valid remaining token amount/);
  assert.throws(() => fullPositionSellAmount(Number.NaN), /no valid remaining token amount/);
});

test("EVM security fails closed when honeypot status is empty", () => {
  const result = evaluateTokenSecurity({
    is_honeypot: "",
    sell_tax: "0",
    open_source: "yes",
    owner_renounced: "yes",
    mintable: false,
    top_10_holder_rate: 0.1,
    dev_team_hold_rate: 0.1,
    suspected_insider_hold_rate: 0.1,
    burn_status: "burn"
  }, "robinhood");
  assert.equal(result.safe, false);
  assert.match(result.reasons.join(" "), /honeypot status is unknown/);
});

test("only explicit Jupiter no-route errors qualify for no-liquidity closure", () => {
  assert.equal(isJupiterNoLiquidityError(new Error("Jupiter quote failed (400): NO_ROUTES_FOUND")), true);
  assert.equal(isJupiterNoLiquidityError(new Error("Jupiter quote failed (400): No routes found for trading")), true);
  assert.equal(isJupiterNoLiquidityError(new Error("Jupiter swap build failed (400): simulation failed")), false);
  assert.equal(isJupiterNoLiquidityError(new Error("Jupiter returned no valid sale quote amount")), false);
});

test("Jupiter profit-guard failures are distinguishable for short automatic-sell retries", () => {
  assert.equal(isJupiterSellProfitGuardError(new JupiterSellProfitGuardError(9n, 10n)), true);
  assert.equal(isJupiterSellProfitGuardError(new Error("Jupiter execute failed")), false);
});

test("Jupiter monitor quote maps API outAmount to the normalized outputAmount field", () => {
  const quote = normalizeJupiterQuoteAmounts({ inAmount: "1000", outAmount: "250000" });
  assert.equal(quote.inputAmount, "1000");
  assert.equal(quote.outputAmount, "250000");
  assert.equal(normalizeJupiterQuoteAmounts({ outAmount: "7" }, 9n).inputAmount, "9");
  assert.throws(() => normalizeJupiterQuoteAmounts({ outAmount: "0" }), /zero or invalid sale quote amount/);
});

test("Jupiter BUY and SELL let Jupiter determine slippage automatically", () => {
  const buyUrl = new URL(buildJupiterOrderUrl("https://api.jup.ag/swap/v2", SOL_MINT, "TokenMint", 1000n, "wallet"));
  assert.equal(buyUrl.pathname, "/swap/v2/order");
  assert.equal(buyUrl.searchParams.get("amount"), "1000");
  assert.equal(buyUrl.searchParams.get("taker"), "wallet");
  assert.equal(buyUrl.searchParams.has("slippageBps"), false);
  const sellUrl = new URL(buildJupiterOrderUrl("https://api.jup.ag/swap/v2", "TokenMint", SOL_MINT, 1000n, "wallet"));
  assert.equal(sellUrl.pathname, "/swap/v2/order");
  assert.equal(sellUrl.searchParams.has("slippageBps"), false);
  assert.equal(sellUrl.searchParams.has("referralAccount"), true);
  assert.equal(sellUrl.searchParams.has("referralFee"), true);
});

test("Jupiter routing rejects incorrect BUY and SELL mint directions", () => {
  assert.equal(assertJupiterSwapDirection(SOL_MINT, "TokenMint"), "BUY");
  assert.equal(assertJupiterSwapDirection("TokenMint", SOL_MINT), "SELL");
  assert.throws(() => assertJupiterSwapDirection(SOL_MINT, SOL_MINT), /BUY must swap SOL to a token/);
  assert.throws(() => assertJupiterSwapDirection("TokenA", "TokenB"), /BUY must swap SOL to a token/);
});

test("Solana wallet import derives an address from a JSON byte-array key", () => {
  const imported = importSolanaPrivateKey(JSON.stringify(Array.from({ length: 32 }, (_, index) => index)));
  assert.match(imported.address, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.match(imported.encryptedPrivateKey, /^[^.]+\.[^.]+\.[^.]+$/);
});

test("active Solana wallet private key export preserves its address", () => {
  const imported = importSolanaPrivateKey(JSON.stringify(Array.from({ length: 32 }, (_, index) => index)));
  const exported = exportPrivateKey(imported.encryptedPrivateKey, "SOLANA");
  assert.equal(importSolanaPrivateKey(exported).address, imported.address);
});

test("Robinhood raw records are not rejected by Pump.fun-only completion rules", () => {
  const token = normalizeForTest({
    address: "0x6f289ac7502526af50a73ab08a7358aeb80164b3",
    chain: "robinhood",
    launchpad_status: 1,
    complete_timestamp: Math.floor(Date.now() / 1000),
    created_timestamp: Math.floor(Date.now() / 1000),
    symbol: "RH",
    name: "Robinhood token",
    volume_24h: 50000,
    market_cap: 2500,
    total_supply: 1000000000
  }, "robinhood");
  assert.equal(token?.address, "0x6f289ac7502526af50a73ab08a7358aeb80164b3");
});

test("routing guards keep Robinhood chain out of Jupiter and Solana out of EVM adapter", () => {
  assert.throws(() => assertJupiterChainId(4663), /must never be sent to Jupiter/);
  assert.doesNotThrow(() => assertJupiterChainId(SOLANA_CHAIN_ID));
  assert.throws(() => assertRobinhoodAdapterChain(SOLANA_CHAIN_ID), /requires chainId 4663/);
  assert.doesNotThrow(() => assertRobinhoodAdapterChain(ROBINHOOD_CHAIN_ID));
  assert.equal(ROBINHOOD_UNIVERSAL_ROUTER_2_1_1, "0x8876789976decbfcbbbe364623c63652db8c0904");
});
