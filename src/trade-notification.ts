import type { JupiterSwapDiagnostic } from "./jupiter.js";

export type AutoTradeNotificationStatus = "SUCCESS" | "FAILED" | "BLOCKED" | "DRY_RUN" | "POST_EXECUTION_ERROR";

export type AutoTradeNotification = {
  operation: "BUY" | "SELL";
  tokenAddress: string;
  tokenSymbol?: string;
  status: AutoTradeNotificationStatus;
  diagnostics: readonly JupiterSwapDiagnostic[];
  summary?: string;
  error?: string;
};

function reported(value: string | number | undefined): string {
  if (value === undefined || value === "unknown") return "not reported";
  return String(value);
}

export function formatAutoTradeNotification(notification: AutoTradeNotification): string {
  const { operation, status, diagnostics } = notification;
  const statusText = {
    SUCCESS: "transaction confirmed",
    FAILED: "trade failed or was not confirmed",
    BLOCKED: "blocked before transaction; no swap was sent",
    DRY_RUN: "dry run only; no live transaction sent",
    POST_EXECUTION_ERROR: "transaction was confirmed, but post-trade processing failed"
  }[status];
  const lines = [
    `Auto-trade ${operation}: ${statusText}`,
    `Token: ${notification.tokenSymbol ? `${notification.tokenSymbol} ` : ""}${notification.tokenAddress}`
  ];

  for (const diagnostic of diagnostics) {
    if (diagnostic.phase === "order") {
      lines.push(
        "Jupiter order:",
        `  Request ID: ${reported(diagnostic.requestId)}`,
        `  Router / mode: ${reported(diagnostic.router)} / ${reported(diagnostic.mode)}`,
        `  Input amount (base units): ${reported(diagnostic.inputAmount)}`,
        `  Quoted output (base units): ${reported(diagnostic.quotedOutputAmount)}`,
        `  Minimum output threshold (base units): ${reported(diagnostic.otherAmountThreshold)}`,
        `  Effective slippage: ${diagnostic.slippageBps === undefined ? "not reported" : `${diagnostic.slippageBps} bps`}`,
        `  Fee: ${reported(diagnostic.feeBps)} bps, mint ${reported(diagnostic.feeMint)}`,
        `  Platform fee: ${reported(diagnostic.platformFeeAmount)} base units, ${reported(diagnostic.platformFeeBps)} bps, mint ${reported(diagnostic.platformFeeMint)}`,
        `  Signature / priority / rent fees (lamports): ${reported(diagnostic.signatureFeeLamports)} / ${reported(diagnostic.prioritizationFeeLamports)} / ${reported(diagnostic.rentFeeLamports)}`
      );
    } else {
      lines.push(
        "Jupiter execution:",
        `  HTTP / execution status: ${reported(diagnostic.httpStatus)} / ${reported(diagnostic.executionStatus)}`,
        `  Signature: ${reported(diagnostic.signature)}`,
        `  Total input / input result (base units): ${reported(diagnostic.totalInputAmount)} / ${reported(diagnostic.inputAmountResult)}`,
        `  Output result / total output (base units): ${reported(diagnostic.outputAmountResult)} / ${reported(diagnostic.totalOutputAmount)}`,
        `  Error code / message: ${reported(diagnostic.errorCode)} / ${reported(diagnostic.errorMessage)}`
      );
    }
  }

  if (notification.summary) lines.push(`Summary: ${notification.summary}`);
  if (notification.error) lines.push(`Details: ${notification.error}`);

  const message = lines.join("\n");
  const maxLength = 3900;
  return message.length <= maxLength
    ? message
    : `${message.slice(0, maxLength - 24)}\n[Details truncated]`;
}
