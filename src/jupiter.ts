import { Keypair, VersionedTransaction } from "@solana/web3.js";
import { config } from "./config.js";
import { minimumNetSellProceeds } from "./trade-logic.js";
import { solanaConnection } from "./wallet.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
export const SOLANA_CHAIN_ID = 101;

export function assertJupiterChainId(chainId: number): void {
  if (chainId === 4663) throw new Error("Routing guard: chainId 4663 must never be sent to Jupiter/Solana");
  if (chainId !== SOLANA_CHAIN_ID) throw new Error(`Routing guard: Jupiter requires Solana chainId ${SOLANA_CHAIN_ID}, received ${chainId}`);
}

export function assertJupiterSwapDirection(inputMint: string, outputMint: string): "BUY" | "SELL" {
  if (inputMint === SOL_MINT && outputMint !== SOL_MINT) return "BUY";
  if (inputMint !== SOL_MINT && outputMint === SOL_MINT) return "SELL";
  throw new Error("Routing guard: Jupiter BUY must swap SOL to a token, and SELL must swap a token to SOL");
}

type JupiterOrder = {
  transaction?: string;
  requestId?: string;
  inputAmount?: string;
  outputAmount?: string;
  otherAmountThreshold?: string;
  feeBps?: number;
  feeMint?: string;
  platformFee?: { amount?: string; feeBps?: number; feeMint?: string };
  slippageBps?: number;
  router?: string;
  mode?: string;
  signatureFeeLamports?: number;
  prioritizationFeeLamports?: number;
  rentFeeLamports?: number;
  [key: string]: unknown;
};

export type JupiterSwapDiagnostic = {
  phase: "order" | "execution";
  side: "BUY" | "SELL";
  requestId?: string;
  router?: string;
  mode?: string;
  inputAmount?: string;
  quotedOutputAmount?: string;
  otherAmountThreshold?: string;
  slippageBps?: number;
  feeBps?: number;
  feeMint?: string;
  platformFeeAmount?: string;
  platformFeeBps?: number;
  platformFeeMint?: string;
  signatureFeeLamports?: number;
  prioritizationFeeLamports?: number;
  rentFeeLamports?: number;
  httpStatus?: number;
  executionStatus?: string;
  signature?: string;
  totalInputAmount?: string;
  inputAmountResult?: string;
  outputAmountResult?: string;
  totalOutputAmount?: string;
  errorCode?: string;
  errorMessage?: string;
};

function jupiterHeaders(): HeadersInit {
  if (!config.JUPITER_API_KEY) throw new Error("JUPITER_API_KEY is not configured");
  return { accept: "application/json", "x-api-key": config.JUPITER_API_KEY };
}

async function readJsonResponse(response: Response): Promise<Record<string, unknown>> {
  const body = await response.text();
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch {}
  throw new Error(`Jupiter returned non-JSON response (${response.status}): ${body.slice(0, 200)}`);
}

function jupiterErrorDetail(body: Record<string, unknown>): string {
  const code = body.errorCode ?? body.error_code ?? body.code;
  const message = body.error ?? body.message ?? "unknown error";
  return `${typeof code === "string" ? `${code}: ` : ""}${String(message)}`;
}

export function isJupiterNoLiquidityError(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  return /\bNO_ROUTES_FOUND\b|no routes? found|no route (?:found|available)|no liquidity route|could not find (?:any )?route/i.test(error.message);
}

function nonnegativeOrderLamports(order: JupiterOrder, field: string): bigint {
  const value = order[field];
  if (value === undefined || value === null) return 0n;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  throw new Error(`Jupiter order has an invalid ${field}`);
}

export function buildJupiterOrderUrl(apiBaseUrl: string, inputMint: string, outputMint: string, amountBaseUnits: bigint, taker?: string): string {
  const side = assertJupiterSwapDirection(inputMint, outputMint);
  const url = new URL(`${apiBaseUrl.replace(/\/+$/, "")}/order`);
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: amountBaseUnits.toString()
  });
  if (taker) params.set("taker", taker);
  if (side === "SELL") {
    params.set("referralAccount", config.JUPITER_REFERRAL_ACCOUNT);
    params.set("referralFee", String(config.JUPITER_REFERRAL_FEE_BPS));
  }
  url.search = params.toString();
  return url.toString();
}

async function fetchJupiterOrder(inputMint: string, outputMint: string, amountBaseUnits: bigint, taker?: string): Promise<JupiterOrder> {
  const response = await fetch(buildJupiterOrderUrl(config.JUPITER_SWAP_V2_API, inputMint, outputMint, amountBaseUnits, taker), {
    headers: jupiterHeaders(),
    signal: AbortSignal.timeout(taker ? 15000 : 10000)
  });
  const quote = await readJsonResponse(response);
  if (!response.ok) throw new Error(`Jupiter order failed (${response.status}): ${jupiterErrorDetail(quote)}`);
  return quote as JupiterOrder;
}

export async function getJupiterQuote(inputMint: string, outputMint: string, amountBaseUnits: bigint): Promise<JupiterOrder> {
  assertJupiterSwapDirection(inputMint, outputMint);
  const quote = await fetchJupiterOrder(inputMint, outputMint, amountBaseUnits);
  return normalizeJupiterQuoteAmounts(quote, amountBaseUnits);
}

export function normalizeJupiterQuoteAmounts(quote: Record<string, unknown>, fallbackInputAmount?: bigint): JupiterOrder {
  const outputAmount = String(quote.outAmount ?? "");
  if (!/^\d+$/.test(outputAmount) || BigInt(outputAmount) <= 0n) {
    throw new Error("Jupiter returned zero or invalid sale quote amount");
  }
  return {
    ...quote,
    inputAmount: String(quote.inAmount ?? fallbackInputAmount ?? ""),
    outputAmount
  };
}

export async function getJupiterOrder(inputMint: string, outputMint: string, amountBaseUnits: bigint, taker: string): Promise<JupiterOrder> {
  assertJupiterSwapDirection(inputMint, outputMint);
  const order = await fetchJupiterOrder(inputMint, outputMint, amountBaseUnits, taker);
  if (typeof order.transaction !== "string" || order.transaction.length === 0) {
    throw new Error(`Jupiter order returned no executable transaction: router=${String(order.router ?? "unknown")} code=${String(order.errorCode ?? "unknown")} message=${String(order.errorMessage ?? "missing transaction")}`);
  }
  return {
    ...order,
    transaction: order.transaction,
    requestId: typeof order.requestId === "string" ? order.requestId : undefined,
    inputAmount: String(order.inAmount ?? amountBaseUnits),
    outputAmount: String(order.outAmount ?? "")
  };
}

function diagnosticField(value: unknown): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : "unknown";
}

function logJupiterOrder(side: "BUY" | "SELL", order: JupiterOrder): void {
  const platformFee = order.platformFee ?? {};
  console.log(`[SOL:Jupiter] order | side=${side} | requestId=${order.requestId ?? "unknown"} | router=${diagnosticField(order.router)} | mode=${diagnosticField(order.mode)} | inputAmount=${order.inputAmount ?? "unknown"} | outAmount=${order.outputAmount ?? "unknown"} | otherAmountThreshold=${order.otherAmountThreshold ?? "unknown"} | slippageBps=${diagnosticField(order.slippageBps)} | feeBps=${diagnosticField(order.feeBps)} | feeMint=${diagnosticField(order.feeMint)} | platformFeeAmount=${diagnosticField(platformFee.amount)} | platformFeeBps=${diagnosticField(platformFee.feeBps)} | platformFeeMint=${diagnosticField(platformFee.feeMint)} | signatureFeeLamports=${diagnosticField(order.signatureFeeLamports)} | prioritizationFeeLamports=${diagnosticField(order.prioritizationFeeLamports)} | rentFeeLamports=${diagnosticField(order.rentFeeLamports)}`);
}

function reportJupiterDiagnostic(
  callback: ((diagnostic: JupiterSwapDiagnostic) => void) | undefined,
  diagnostic: JupiterSwapDiagnostic
): void {
  try {
    callback?.(diagnostic);
  } catch (error) {
    console.error("[SOL:Jupiter] Failed to record trade diagnostic:", error);
  }
}

export class JupiterSellProfitGuardError extends Error {
  constructor(minimumNetProceeds: bigint, minimumCostBasis: bigint) {
    super(`Jupiter SELL protected against loss: minimum net output ${minimumNetProceeds} lamports does not exceed remaining cost basis ${minimumCostBasis} lamports`);
    this.name = "JupiterSellProfitGuardError";
  }
}

export function isJupiterSellProfitGuardError(error: unknown): error is JupiterSellProfitGuardError {
  return error instanceof JupiterSellProfitGuardError;
}

export async function executeJupiterSwap(encryptedPrivateKey: string, inputMint: string, outputMint: string, amountBaseUnits: bigint, dryRun: boolean, chainId = SOLANA_CHAIN_ID, minimumOutputAmount?: bigint, onDiagnostic?: (diagnostic: JupiterSwapDiagnostic) => void): Promise<{ dryRun: boolean; requestId?: string; signature?: string; order: JupiterOrder }> {
  const side = assertJupiterSwapDirection(inputMint, outputMint);
  assertJupiterChainId(chainId);
  console.log(`[SOL:Jupiter] swap start | input=${inputMint} | output=${outputMint} | dryRun=${dryRun}`);
  const wallet = Keypair.fromSecretKey(await decryptForSwap(encryptedPrivateKey));
  const order = await getJupiterOrder(inputMint, outputMint, amountBaseUnits, wallet.publicKey.toBase58());
  if (!order.transaction) throw new Error("Jupiter returned no executable transaction");
  logJupiterOrder(side, order);
  const platformFee = order.platformFee ?? {};
  reportJupiterDiagnostic(onDiagnostic, {
    phase: "order",
    side,
    requestId: order.requestId,
    router: diagnosticField(order.router),
    mode: diagnosticField(order.mode),
    inputAmount: order.inputAmount,
    quotedOutputAmount: order.outputAmount,
    otherAmountThreshold: order.otherAmountThreshold,
    slippageBps: order.slippageBps,
    feeBps: order.feeBps,
    feeMint: order.feeMint,
    platformFeeAmount: platformFee.amount,
    platformFeeBps: platformFee.feeBps,
    platformFeeMint: platformFee.feeMint,
    signatureFeeLamports: order.signatureFeeLamports,
    prioritizationFeeLamports: order.prioritizationFeeLamports,
    rentFeeLamports: order.rentFeeLamports
  });
  const transactionBytes = Uint8Array.from(atob(order.transaction), (character) => character.charCodeAt(0));
  const transaction = VersionedTransaction.deserialize(transactionBytes);
  if (minimumOutputAmount !== undefined) {
    if (side !== "SELL") throw new Error("A sell break-even limit cannot be applied to a BUY");
    if (typeof order.otherAmountThreshold !== "string" || !/^\d+$/.test(order.otherAmountThreshold)) {
      throw new Error("Jupiter SELL order is missing its on-chain minimum output; no swap was executed");
    }
    const feeForMessageResponse = await solanaConnection.getFeeForMessage(transaction.message, "confirmed");
    const feeForMessage = feeForMessageResponse.value;
    if (feeForMessage === null || !Number.isSafeInteger(feeForMessage) || feeForMessage < 0) {
      throw new Error("Could not estimate Jupiter SELL transaction fees; no swap was executed");
    }
    const rentCosts = nonnegativeOrderLamports(order, "rentFeeLamports");
    const reportedFeeBps = typeof order.feeBps === "number" && Number.isInteger(order.feeBps) && order.feeBps >= 0 ? order.feeBps : 0;
    const outputFeeBps = Math.max(config.JUPITER_REFERRAL_FEE_BPS, reportedFeeBps);
    const minimumNetProceeds = minimumNetSellProceeds(
      BigInt(order.otherAmountThreshold),
      outputFeeBps,
      BigInt(feeForMessage) + rentCosts
    );
    console.log(`[SOL:Jupiter] SELL net-profit guard | outAmount=${order.outputAmount ?? "unknown"} | otherAmountThreshold=${order.otherAmountThreshold} | feeBps=${reportedFeeBps} | feeMint=${order.feeMint ?? "unknown"} | modeledOutputFeeBps=${outputFeeBps} | estimatedTransactionAndRentCosts=${BigInt(feeForMessage) + rentCosts} | minimumNetProceeds=${minimumNetProceeds} | requiredNetProceeds=${minimumOutputAmount}`);
    if (minimumNetProceeds <= minimumOutputAmount) {
      throw new JupiterSellProfitGuardError(minimumNetProceeds, minimumOutputAmount);
    }
  }
  if (dryRun) return { dryRun: true, requestId: order.requestId, order };
  transaction.sign([wallet]);

  if (!order.requestId) throw new Error("Jupiter order is missing requestId; transaction was not executed");
  const executeResponse = await fetch(`${config.JUPITER_SWAP_V2_API.replace(/\/+$/, "")}/execute`, {
    method: "POST",
    headers: { ...jupiterHeaders(), "content-type": "application/json" },
    body: JSON.stringify({
      signedTransaction: Buffer.from(transaction.serialize()).toString("base64"),
      requestId: order.requestId
    }),
    signal: AbortSignal.timeout(30000)
  });
  const result = await readJsonResponse(executeResponse);
  reportJupiterDiagnostic(onDiagnostic, {
    phase: "execution",
    side,
    httpStatus: executeResponse.status,
    executionStatus: diagnosticField(result.status),
    signature: typeof result.signature === "string" ? result.signature : undefined,
    totalInputAmount: diagnosticField(result.totalInputAmount),
    inputAmountResult: diagnosticField(result.inputAmountResult),
    outputAmountResult: diagnosticField(result.outputAmountResult),
    totalOutputAmount: diagnosticField(result.totalOutputAmount),
    errorCode: diagnosticField(result.code),
    errorMessage: diagnosticField(result.error ?? result.errorMessage)
  });
  if (!executeResponse.ok) throw new Error(`Jupiter execute failed (${executeResponse.status}): ${jupiterErrorDetail(result)}`);
  if (result.status !== "Success") {
    const failedSignature = typeof result.signature === "string" && result.signature ? ` signature=${result.signature}` : "";
    throw new Error(`Jupiter execute failed (code ${String(result.code ?? "unknown")}${failedSignature}): ${String(result.error ?? result.errorMessage ?? "transaction was not confirmed")}`);
  }
  if (typeof result.signature !== "string" || !result.signature) {
    throw new Error("Jupiter execute reported success without a transaction signature");
  }
  if (typeof result.totalOutputAmount !== "string" || !/^\d+$/.test(result.totalOutputAmount)) {
    throw new Error(`Jupiter execute reported success for ${result.signature} without a valid totalOutputAmount; reconcile this transaction before retrying`);
  }
  console.log(`[SOL:Jupiter] execution amounts | side=${side} | tx=${result.signature} | totalInputAmount=${diagnosticField(result.totalInputAmount)} | inputAmountResult=${diagnosticField(result.inputAmountResult)} | outputAmountResult=${diagnosticField(result.outputAmountResult)} | totalOutputAmount=${result.totalOutputAmount} | feeMint=${diagnosticField(order.feeMint)}`);
  const executedOrder = { ...order, outputAmount: result.totalOutputAmount };
  console.log(`[SOL:Jupiter] ${side} confirmed | tx=${result.signature}`);
  return { dryRun: false, signature: result.signature, requestId: order.requestId, order: executedOrder };
}

export async function getTokenPriceInSol(tokenMint: string): Promise<number> {
  const params = new URLSearchParams({ ids: `${tokenMint},${SOL_MINT}` });
  const response = await fetch(`${config.JUPITER_PRICE_API}?${params}`, { headers: { ...jupiterHeaders(), accept: "application/json" }, signal: AbortSignal.timeout(5000) });
  const body = await response.json() as Record<string, { usdPrice?: number }>;
  if (!response.ok) throw new Error(`Jupiter price failed (${response.status})`);
  const tokenUsd = body[tokenMint]?.usdPrice;
  const solUsd = body[SOL_MINT]?.usdPrice;
  if (typeof tokenUsd !== "number" || typeof solUsd !== "number" || !Number.isFinite(tokenUsd) || !Number.isFinite(solUsd) || solUsd <= 0 || tokenUsd <= 0) throw new Error("Jupiter price response is incomplete");
  return tokenUsd / solUsd;
}

async function decryptForSwap(encryptedPrivateKey: string): Promise<Uint8Array> {
  const { decryptPrivateKey } = await import("./wallet.js");
  return decryptPrivateKey(encryptedPrivateKey);
}

export { SOL_MINT };