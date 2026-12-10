import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
process.env.DATABASE_URL ??= "postgresql://user:pass@localhost:5432/test";
process.env.WALLET_ENCRYPTION_KEY ??= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
// Lower both spacing knobs so the suite runs quickly; the default (10 s) is covered by the existing gmgn test.
process.env.GMGN_REQUEST_DELAY_MS = "1000";
process.env.GMGN_REQUEST_DELAY_FLOOR_MS = "1000";
process.env.GMGN_RATE_LIMIT_COOLDOWN_MS = "1000";
process.env.GMGN_DEXSCREENER_REQUEST_DELAY_MS = "0";
process.env.GMGN_SCAN_REJECT_CACHE_BASE_TTL_MS = "2500";
process.env.GMGN_SCAN_REJECT_CACHE_MAX_TTL_MS = "5000";

const dir = await mkdtemp(join(tmpdir(), "gmgn-scan-cache-test-"));
const log = join(dir, "requests.log");
const cli = join(dir, "gmgn-cli");
await writeFile(cli, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const mode = process.env.GMGN_TEST_MODE ?? "safe";
appendFileSync(process.env.GMGN_TEST_REQUEST_LOG, process.argv.slice(2, 4).join(" ") + "|" + mode + "\\n");
if (mode === "fail") { console.error("boom"); process.exit(1); }
if (mode === "trenches") {
  const now = Math.floor(Date.now() / 1000);
  console.log(JSON.stringify({ completed: [{ address: "AddrOne", launchpad_status: 1, complete_timestamp: now, created_timestamp: now, volume_24h: 100, market_cap: 5, total_supply: 1000, symbol: "T" }] }));
} else if (mode === "unsafe") {
  console.log(JSON.stringify({ renounced_mint: false, renounced_freeze_account: true, top_10_holder_rate: 0.1, burn_status: "burn" }));
} else {
  console.log(JSON.stringify({ renounced_mint: true, renounced_freeze_account: true, top_10_holder_rate: 0.1, burn_status: "burn" }));
}
`);
await chmod(cli, 0o755);
process.env.GMGN_CLI_BIN = cli;
process.env.GMGN_TEST_REQUEST_LOG = log;

const { checkTokenSecurity, checkTokenSecurityForScan, discoverBondingCurveTokens, isIncompleteSecurityResult } = await import("../src/gmgn.ts");

const requestCount = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).length;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test.after(async () => { await rm(dir, { recursive: true, force: true }); });

test("scan reuses a safe verdict even if the shorter per-call cache is refreshed with a different answer", async () => {
  process.env.GMGN_TEST_MODE = "safe";
  const first = await checkTokenSecurityForScan("sol", "scan-safe", "key-a");
  assert.equal(first.safe, true);
  process.env.GMGN_TEST_MODE = "unsafe";
  assert.equal((await checkTokenSecurity("sol", "scan-safe", true, "key-a")).safe, false);
  const before = await requestCount();
  assert.equal((await checkTokenSecurityForScan("sol", "scan-safe", "key-a")).safe, true);
  assert.equal(await requestCount(), before);
});

test("scan rejections are re-evaluated after the backoff window and a pass clears the streak", async () => {
  process.env.GMGN_TEST_MODE = "unsafe";
  assert.equal((await checkTokenSecurityForScan("sol", "scan-reject", "key-b")).safe, false);
  process.env.GMGN_TEST_MODE = "safe";
  assert.equal((await checkTokenSecurity("sol", "scan-reject", true, "key-b")).safe, true);
  assert.equal((await checkTokenSecurityForScan("sol", "scan-reject", "key-b")).safe, false);
  await sleep(1800);
  assert.equal((await checkTokenSecurityForScan("sol", "scan-reject", "key-b")).safe, true);
});

test("an incomplete GMGN lookup is not kept as a scan verdict", async () => {
  process.env.GMGN_TEST_MODE = "fail";
  const failed = await checkTokenSecurityForScan("sol", "scan-fail", "key-c");
  assert.equal(failed.safe, false);
  assert.match(failed.reasons.join(" "), /could not be completed/);
  assert.equal(isIncompleteSecurityResult(failed), true);
  process.env.GMGN_TEST_MODE = "safe";
  assert.equal((await checkTokenSecurity("sol", "scan-fail", true, "key-c")).safe, true);
  const recovered = await checkTokenSecurityForScan("sol", "scan-fail", "key-c");
  assert.equal(recovered.safe, true);
  assert.equal(isIncompleteSecurityResult(recovered), false);
});

test("DexScreener paid results are cached across discovery calls; failed checks are not", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let respondWith: "paid" | "unpaid" | "error" = "paid";
  globalThis.fetch = async () => {
    fetchCalls++;
    if (respondWith === "error") return new Response("nope", { status: 429 });
    const body = respondWith === "paid" ? { orders: [{ type: "tokenProfile", status: "approved" }] } : { orders: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    process.env.GMGN_TEST_MODE = "trenches";
    respondWith = "error";
    const failed = await discoverBondingCurveTokens({ apiKey: "key-d", completedMaxBondingAgeHours: 24, completedMaxTokenAgeHours: 24 });
    assert.equal(failed.reliable, false);
    assert.equal(fetchCalls, 1);
    respondWith = "paid";
    const first = await discoverBondingCurveTokens({ apiKey: "key-d", completedMaxBondingAgeHours: 24, completedMaxTokenAgeHours: 24 });
    assert.deepEqual(first.tokens.map((token) => token.address), ["AddrOne"]);
    assert.equal(fetchCalls, 2);
    const second = await discoverBondingCurveTokens({ apiKey: "key-d", completedMaxBondingAgeHours: 24, completedMaxTokenAgeHours: 24 });
    assert.deepEqual(second.tokens.map((token) => token.address), ["AddrOne"]);
    assert.equal(second.reliable, true);
    assert.equal(fetchCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
