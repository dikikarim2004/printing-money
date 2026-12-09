import assert from "node:assert/strict";
import test from "node:test";
import { formatAutoTradeNotification } from "../src/trade-notification.js";

test("auto-trade notification includes Jupiter order and execution details", () => {
  const message = formatAutoTradeNotification({
    operation: "SELL",
    tokenAddress: "TokenMint",
    tokenSymbol: "TOKEN",
    status: "SUCCESS",
    diagnostics: [
      {
        phase: "order",
        side: "SELL",
        requestId: "request-1",
        router: "iris",
        mode: "manual",
        inputAmount: "1000",
        quotedOutputAmount: "250",
        otherAmountThreshold: "240",
        slippageBps: 125,
        feeBps: 50,
        feeMint: "So111",
        platformFeeAmount: "2",
        platformFeeBps: 50,
        platformFeeMint: "So111"
      },
      {
        phase: "execution",
        side: "SELL",
        httpStatus: 200,
        executionStatus: "Success",
        signature: "transaction-signature",
        totalInputAmount: "1000",
        totalOutputAmount: "245"
      }
    ]
  });

  assert.match(message, /Auto-trade SELL: transaction confirmed/);
  assert.match(message, /Minimum output threshold \(base units\): 240/);
  assert.match(message, /Effective slippage: 125 bps/);
  assert.match(message, /HTTP \/ execution status: 200 \/ Success/);
  assert.match(message, /Signature: transaction-signature/);
  assert.match(message, /Total input \/ input result \(base units\): 1000 \/ not reported/);
});

test("auto-trade notifications stay below Telegram's message size limit", () => {
  const message = formatAutoTradeNotification({
    operation: "BUY",
    tokenAddress: "TokenMint",
    status: "FAILED",
    diagnostics: [],
    error: "error detail ".repeat(1000)
  });

  test("Anti-Rug block notification makes clear that no swap was sent and includes the reason", () => {
    const message = formatAutoTradeNotification({
      operation: "BUY",
      tokenAddress: "TokenMint",
      status: "BLOCKED",
      diagnostics: [],
      summary: "Automatic BUY blocked by Anti-Rug. FAIL: mint authority is active"
    });

    assert.match(message, /blocked before transaction; no swap was sent/);
    assert.match(message, /mint authority is active/);
  });

  assert.ok(message.length <= 3900);
  assert.match(message, /\[Details truncated\]$/);
});
