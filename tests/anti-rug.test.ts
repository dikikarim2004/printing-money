import test from "node:test";
import assert from "node:assert/strict";

const { checkAntiRug, evaluateAntiRugReport, formatAntiRugAssessment } = await import("../src/anti-rug.ts");

const thresholds = {
  antiRugMaxTop10HolderPercent: 20,
  antiRugMinLiquidityLockPercent: 100
};
const report = {
  token: { mintAuthority: null, freezeAuthority: null },
  score_normalised: 20,
  graphInsidersDetected: 0,
  topHolders: [
    ...Array.from({ length: 10 }, (_, index) => ({
      address: `token-account-${index}`,
      owner: `holder-${index}`,
      pct: 2
    })),
    { address: "pool-token-account", owner: "raydium-pool", pct: 50 }
  ],
  markets: [{ pubkey: "raydium-pool", lp: { lpLockedPct: 100 } }]
};

test("accepts 20% top-holder concentration, fully locked LP, disabled authorities, and zero insiders", () => {
  const result = evaluateAntiRugReport(report, thresholds, "2026-01-01T00:00:00.000Z");
  assert.equal(result.status, "pass");
  assert.equal(result.top10HolderPercent, 20);
  assert.equal(result.liquidityLockedPercent, 100);
  assert.equal(result.graphInsidersDetected, 0);
});

test("rejects active authorities, excess holder concentration, incomplete LP lock, and detected insiders", () => {
  const excessiveTopHolders = {
    ...report,
    topHolders: report.topHolders.map((holder, index) => ({ ...holder, pct: index === 0 ? 2.1 : holder.pct }))
  };
  const result = evaluateAntiRugReport(
    {
      ...excessiveTopHolders,
      token: { mintAuthority: "active-mint-authority", freezeAuthority: null },
      score_normalised: 21,
      graphInsidersDetected: 1,
      markets: [{ pubkey: "raydium-pool", lp: { lpLockedPct: 99.99 } }]
    },
    thresholds
  );
  assert.equal(result.status, "fail");
  assert.equal(result.mintAuthorityActive, true);
  assert.equal(result.reasons.some((reason) => reason.includes("top-10")), true);
  assert.equal(result.reasons.some((reason) => reason.includes("LP lock")), true);
  assert.equal(result.reasons.some((reason) => reason.includes("insider")), true);
  assert.equal(result.reasons.some((reason) => reason.includes("score_normalised")), true);
});

test("marks missing report fields unavailable and formats the result without claiming a pass", () => {
  const result = evaluateAntiRugReport({ markets: [], topHolders: [] }, thresholds);
  assert.equal(result.status, "unavailable");
  assert.equal(result.top10HolderPercent, null);
  assert.equal(formatAntiRugAssessment(result).startsWith("UNAVAILABLE:"), true);
});

test("requests public RugCheck reports without sending an API key", async () => {
  const originalFetch = globalThis.fetch;
  let observedUrl = "";
  let observedHeaders: Headers | undefined;
  globalThis.fetch = async (input, init) => {
    observedUrl = String(input);
    observedHeaders = new Headers(init?.headers);
    return new Response(JSON.stringify(report), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await checkAntiRug("So11111111111111111111111111111111111111112", thresholds);
    assert.equal(result.status, "pass");
    assert.equal(observedUrl, "https://api.rugcheck.xyz/v1/tokens/So11111111111111111111111111111111111111112/report");
    assert.equal(observedHeaders?.has("X-API-KEY"), false);
    assert.equal(result.providerRisks.length, 0);
    assert.match(formatAntiRugAssessment(result), /source=RugCheck public API; checkedAt=/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("deduplicates concurrent mint checks and rate-limits distinct reports globally", async () => {
  const originalFetch = globalThis.fetch;
  const requestTimes: number[] = [];
  globalThis.fetch = async () => {
    requestTimes.push(Date.now());
    return new Response(JSON.stringify(report), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const mintA = "So11111111111111111111111111111111111111112";
    const mintB = "11111111111111111111111111111111";
    await Promise.all([
      checkAntiRug(mintA, thresholds),
      checkAntiRug(mintA, thresholds),
      checkAntiRug(mintB, thresholds)
    ]);
    assert.equal(requestTimes.length, 2);
    assert.ok(requestTimes[1] - requestTimes[0] >= 1_000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("blocks at the documented Warning threshold of score_normalised 21", () => {
  const result = evaluateAntiRugReport({
    ...report,
    score_normalised: 21,
    risks: [
      { name: "Creator history of rugged tokens", level: "danger", value: "" },
      { name: "Low Liquidity", level: "danger", value: "$236.47" }
    ]
  }, thresholds);
  assert.equal(result.status, "fail");
  assert.equal(result.reasons.some((reason) => reason.includes("must be below 21")), true);
  assert.deepEqual(result.providerRisks, [
    "Creator history of rugged tokens [danger]",
    "Low Liquidity [danger] ($236.47)"
  ]);
  assert.match(formatAntiRugAssessment(result), /RugCheck flags: Creator history of rugged tokens \[danger\]/);
});
