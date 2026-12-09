import type { DiscoveredToken, UnboundedDiscoveredToken } from "./types.js";
import { executeJupiterSwap, getJupiterQuote, isJupiterNoLiquidityError, isJupiterSellProfitGuardError, SOLANA_CHAIN_ID, SOL_MINT, type JupiterSwapDiagnostic } from "./jupiter.js";
import { PublicKey } from "@solana/web3.js";
import { config } from "./config.js";
import { createTradePosition, countOpenTradePositions, findOpenTradePosition, findOpenTradePositionById, getActiveWallet, getTelegramUser, getTraderConfig, getUserFeedConfig, getUserGmgnApiKey, listAutoTradeConfigs, listOpenTradePositions, updateTradePosition } from "./repository.js";
import { notifyAutoTradeResult } from "./telegram.js";
import { getSolBalance, solanaConnection } from "./wallet.js";
import { executeRobinhoodSwap, getRobinhoodSellQuote } from "./evm-adapter/robinhood.js";
import { checkTokenSecurity } from "./gmgn.js";
import { addProfitMargin, canRetryAfterInsufficientBalanceFailure, calculatePositionPnl, exceedsEntryPriceIncrease, fallsBelowEntryPriceDecrease, fullPositionSellAmount, newTokenAccountRentLamports, quoteExceedsBreakEven, remainingCostBasisAfterRealized, resolvePositionCostBasis } from "./trade-logic.js";
import { passesFeedFilters, type FeedFilterSettings } from "./feed-filters.js";
import { checkAntiRug, formatAntiRugAssessment } from "./anti-rug.js";
import { forEachConcurrent } from "./concurrency.js";

const SOL_DECIMALS = 9;
const POSITION_POLL_MS = 2000;
const POSITION_POLL_RETRY_MS = 5000;
const MAX_POSITION_POLL_RETRY_MS = 60 * 1000;
const POSITION_MONITOR_RETRY_MS = 5 * 60 * 1000;
const MAX_POSITION_MONITOR_RETRY_MS = 6 * 60 * 60 * 1000;
const AUTO_TRADE_CONCURRENCY = 4;
const tokenLocks = new Set<string>();
const positionLocks = new Set<string>();
const notifiedTradeFailures = new Set<string>();
const insufficientSolBalanceByWallet = new Map<string, { balance: number; positionSize: number }>();
const blockedAutomaticSells = new Set<string>();
const automaticSellRetryAt = new Map<string, number>();
const retryThresholdSellEveryPoll = new Set<string>();
const positionMonitorRetryAt = new Map<string, number>();
const positionMonitorFailures = new Map<string, number>();
const solanaWalletFlowCache = new Map<string, { deltaLamports: bigint; newTokenAccountRentLamports: bigint }>();
let pollInProgress = false;
let positionPollFailures = 0;
let positionPollRetryAt = 0;

type AutoTradeToken = (DiscoveredToken | UnboundedDiscoveredToken) & {
  xMentionCount?: number | null;
  jumlah_volume?: number | null;
};

class AntiRugBlockedError extends Error {}

function tokenDecimals(token: AutoTradeToken): number {
  const raw = token.rawData;
  if (raw && typeof raw === "object" && typeof (raw as { decimals?: unknown }).decimals === "number") return (raw as { decimals: number }).decimals;
  return 6;
}

function baseUnits(value: number, decimals: number): bigint {
  return BigInt(Math.max(1, Math.round(value * 10 ** decimals)));
}

function orderAmount(order: { outputAmount?: string }): number {
  if (!order.outputAmount || !/^\d+$/.test(order.outputAmount)) throw new Error("Jupiter order has no valid outputAmount");
  return Number(order.outputAmount);
}

async function getSolanaWalletTransactionFlow(signature: string, walletAddress: string, tokenMint: string): Promise<{ deltaLamports: bigint; newTokenAccountRentLamports: bigint }> {
  const cacheKey = `${signature}:${walletAddress}:${tokenMint}`;
  const cached = solanaWalletFlowCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const transaction = await solanaConnection.getTransaction(signature, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0
  });
  if (!transaction?.meta) throw new Error(`Cannot verify SOL cash flow for transaction ${signature}; automatic sell is paused`);
  if (transaction.meta.err) throw new Error(`Entry/realized transaction ${signature} failed on-chain; automatic sell is paused`);
  const message = transaction.transaction.message;
  if (message.version === 0 && message.addressTableLookups.length > 0 && !transaction.meta.loadedAddresses) {
    throw new Error(`RPC omitted loaded addresses for transaction ${signature}; automatic sell is paused`);
  }
  const accountKeys = message.version === 0
    ? message.getAccountKeys({
      accountKeysFromLookups: transaction.meta.loadedAddresses ?? { writable: [], readonly: [] }
    }).keySegments().flat()
    : message.accountKeys;
  const accountIndex = accountKeys.findIndex((key) => key.toBase58() === walletAddress);
  if (accountIndex < 0) throw new Error(`Wallet ${walletAddress} is missing from transaction ${signature}; automatic sell is paused`);
  const preBalance = transaction.meta.preBalances[accountIndex];
  const postBalance = transaction.meta.postBalances[accountIndex];
  if (!Number.isSafeInteger(preBalance) || !Number.isSafeInteger(postBalance)) {
    throw new Error(`Transaction ${signature} has invalid SOL balance metadata; automatic sell is paused`);
  }
  const deltaLamports = BigInt(postBalance) - BigInt(preBalance);
  const preTokenAccounts = new Set((transaction.meta.preTokenBalances ?? [])
    .filter((balance) => balance.mint === tokenMint && balance.owner === walletAddress)
    .map((balance) => balance.accountIndex));
  const postTokenAccountIndices = (transaction.meta.postTokenBalances ?? [])
    .filter((balance) => balance.mint === tokenMint && balance.owner === walletAddress)
    .map((balance) => balance.accountIndex);
  const newlyLockedTokenAccountRent = newTokenAccountRentLamports(
    preTokenAccounts,
    postTokenAccountIndices,
    transaction.meta.preBalances,
    transaction.meta.postBalances
  );
  const flow = { deltaLamports, newTokenAccountRentLamports: newlyLockedTokenAccountRent };
  solanaWalletFlowCache.set(cacheKey, flow);
  return flow;
}

export async function getSolanaPositionCashFlow(position: Awaited<ReturnType<typeof listOpenTradePositions>>[number]): Promise<{ entryCostLamports: bigint; realizedProceedsLamports: bigint; remainingCostBasisLamports: bigint }> {
  const wallet = await getActiveWallet(Number(position.telegramId), "SOLANA");
  if (!wallet) throw new Error("A Solana trading wallet is not configured; automatic sell is paused");
  if (!position.txHash || position.txHash.startsWith("DRY_RUN:")) {
    throw new Error("Cannot verify the original BUY transaction; automatic sell is paused to avoid realizing an unverified loss");
  }
  const entryFlow = await getSolanaWalletTransactionFlow(position.txHash, wallet.walletAddress, position.tokenAddress);
  if (entryFlow.deltaLamports >= 0n) throw new Error(`BUY transaction ${position.txHash} did not debit SOL from the active wallet; automatic sell is paused`);
  const entryCostLamports = -entryFlow.deltaLamports - entryFlow.newTokenAccountRentLamports;
  if (entryCostLamports <= 0n) throw new Error(`BUY transaction ${position.txHash} has no verifiable SOL cost after excluding token-account rent; automatic sell is paused`);
  let realizedProceedsLamports = 0n;
  const priorSells = [
    { proceeds: position.takeProfit1Sol ?? 0, signature: position.takeProfit1TxHash },
    { proceeds: position.takeProfit2Sol ?? 0, signature: position.takeProfit2TxHash }
  ];
  for (const priorSell of priorSells) {
    if (priorSell.proceeds <= 0 && !priorSell.signature) continue;
    if (!priorSell.signature || priorSell.signature.startsWith("DRY_RUN:")) {
      throw new Error("Cannot verify a prior SELL transaction; automatic sell is paused to avoid realizing an unverified loss");
    }
    realizedProceedsLamports += (await getSolanaWalletTransactionFlow(priorSell.signature, wallet.walletAddress, position.tokenAddress)).deltaLamports;
  }
  return {
    entryCostLamports,
    realizedProceedsLamports,
    remainingCostBasisLamports: remainingCostBasisAfterRealized(entryCostLamports, realizedProceedsLamports)
  };
}

function isSolanaTradeChain(chain: string): boolean {
  return chain === config.GMGN_CHAIN || chain === "stonk";
}

function selectedTradeChain(feedChain: string): string {
  return feedChain === "SOLANA" ? config.GMGN_CHAIN : "sol";
}

export function formatAutoTradeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const details = error as Error & { signature?: unknown; transactionLogs?: unknown; logs?: unknown };
  const lines = [error.message];
  if (typeof details.signature === "string" && details.signature) lines.push(`Signature: ${details.signature}`);
  const transactionLogs = Array.isArray(details.transactionLogs) ? details.transactionLogs : Array.isArray(details.logs) ? details.logs : [];
  if (transactionLogs.length) lines.push(`Simulation logs:\n${transactionLogs.join("\n")}`);
  return lines.join("\n");
}

export function formatUserTradeError(operation: "BUY" | "SELL", error: unknown): string {
  const detail = formatAutoTradeError(error);
  if (/insufficient SOL balance|Auto BUY paused/i.test(detail)) return `${detail} Add SOL to the trading wallet or lower the configured position size.`;
  if (/Posisi OPEN untuk token ini sudah ada/i.test(detail)) return `${operation} skipped: an open position already exists for this token.`;
  if (/Maksimal posisi OPEN/i.test(detail)) return `${operation} skipped: the maximum number of open positions has been reached.`;
  if (/insufficient lamports|insufficient funds|insufficient balance/i.test(detail)) return `${operation} failed: wallet balance is insufficient for the trade and network fees.`;
  if (/IncorrectProgramId|InvalidAccountData|invalid account data/i.test(detail)) return `${operation} failed: Jupiter returned a route incompatible with Token-2022. The transaction was not confirmed.`;
  if (/Jupiter quote failed|Failed to get quotes|no route|route not found/i.test(detail)) return `${operation} failed: Jupiter found no liquidity route for this token.`;
  if (/Jupiter swap build failed/i.test(detail)) return `${operation} failed: Jupiter could not build the transaction.`;
  if (/Simulation failed|simulation failed/i.test(detail)) return `${operation} failed: the blockchain rejected the simulation. No position was changed.`;
  if (/timed out|timeout|fetch failed|network/i.test(detail)) return `${operation} failed: the blockchain or Jupiter service did not respond in time.`;
  return `${operation} failed: the transaction was not processed. Contact the operator.`;
}

async function notifyTradeFailureOnce(key: string, operation: "BUY" | "SELL", telegramId: bigint, tokenAddress: string, tokenSymbol: string | null | undefined, error: unknown, diagnostics: readonly JupiterSwapDiagnostic[] = [], transactionConfirmed = false): Promise<void> {
  if (notifiedTradeFailures.has(key)) return;
  notifiedTradeFailures.add(key);
  const executionSucceeded = transactionConfirmed || diagnostics.some((diagnostic) => diagnostic.phase === "execution" && diagnostic.executionStatus === "Success");
  await notifyAutoTradeResult(telegramId, {
    operation,
    tokenAddress,
    tokenSymbol: tokenSymbol ?? undefined,
    status: executionSucceeded ? "POST_EXECUTION_ERROR" : "FAILED",
    diagnostics,
    summary: executionSucceeded
      ? "The transaction was confirmed, but post-trade processing failed. Verify the transaction before retrying."
      : diagnostics.length ? formatUserTradeError(operation, error) : `Auto-trade ${operation} failed before transaction confirmation.`,
    error: formatAutoTradeError(error)
  });
}

async function openForUser(
  token: AutoTradeToken,
  trader: Awaited<ReturnType<typeof listAutoTradeConfigs>>[number],
  throwOnFailure = false,
  antiRugFeed?: FeedFilterSettings
): Promise<Awaited<ReturnType<typeof executeJupiterSwap>> | undefined> {
  const telegramId = trader.telegramId;
  const lockKey = `${telegramId}:${token.address}`;
  const jupiterDiagnostics: JupiterSwapDiagnostic[] = [];
  let transactionConfirmed = false;
  let solBalanceKey: string | undefined;
  let solBalanceBeforeBuy: number | undefined;
  if (tokenLocks.has(lockKey)) return;
  tokenLocks.add(lockKey);
  try {
    const chain = token.chain ?? config.GMGN_CHAIN;
    if (await findOpenTradePosition(telegramId, token.address, chain)) {
      if (throwOnFailure) throw new Error("Posisi OPEN untuk token ini sudah ada");
      return;
    }
    if (await countOpenTradePositions(telegramId, chain) >= trader.maxTradePositions) {
      if (throwOnFailure) throw new Error(`Maksimal posisi OPEN (${trader.maxTradePositions}) sudah tercapai`);
      return;
    }
    const user = await getTelegramUser(Number(telegramId));
    if (!user) throw new Error(`Telegram wallet not found for ${telegramId}`);
    const wallet = await getActiveWallet(Number(telegramId), isSolanaTradeChain(chain) ? "SOLANA" : "ROBINHOOD");
    if (!wallet) throw new Error(`A ${chain} trading wallet is not configured`);
    const decimals = tokenDecimals(token);
    if (isSolanaTradeChain(chain)) {
      solBalanceKey = `${telegramId}:${wallet.walletAddress}`;
      solBalanceBeforeBuy = await getSolBalance(wallet.walletAddress);
      const priorInsufficientBalance = insufficientSolBalanceByWallet.get(solBalanceKey);
      if (priorInsufficientBalance && !canRetryAfterInsufficientBalanceFailure(
        priorInsufficientBalance.balance,
        priorInsufficientBalance.positionSize,
        solBalanceBeforeBuy,
        trader.solAmountTradePerPosition
      )) {
        console.warn(`Auto-buy retry paused after insufficient SOL | user=${telegramId} | token=${token.address} | balance=${solBalanceBeforeBuy.toFixed(9)} SOL | position=${trader.solAmountTradePerPosition.toFixed(9)} SOL`);
        const error = new Error("Auto BUY paused after an insufficient-SOL failure; increase the wallet balance or lower the position size to an amount the wallet can cover.");
        if (throwOnFailure) throw error;
        return;
      }
      if (priorInsufficientBalance !== undefined) insufficientSolBalanceByWallet.delete(solBalanceKey);
      if (solBalanceBeforeBuy < trader.solAmountTradePerPosition) {
        insufficientSolBalanceByWallet.set(solBalanceKey, {
          balance: solBalanceBeforeBuy,
          positionSize: trader.solAmountTradePerPosition
        });
        throw new Error(`Insufficient SOL balance for configured position: wallet has ${solBalanceBeforeBuy.toFixed(9)} SOL, position requires ${trader.solAmountTradePerPosition.toFixed(9)} SOL before network and account-creation costs.`);
      }
    }
    const securityChain = chain === "stonk" ? "sol" : chain;
    const apiKey = await getUserGmgnApiKey(Number(telegramId));
    const security = await checkTokenSecurity(securityChain, token.address, true, apiKey);
    if (!security.safe) throw new Error(`Token blocked by CA security: ${security.reasons.join("; ")}`);
    if (antiRugFeed?.antiRugEnabled) {
      const assessment = await checkAntiRug(token.address, antiRugFeed);
      if (assessment.status !== "pass") {
        throw new AntiRugBlockedError(
          `Automatic BUY blocked by Anti-Rug. ${formatAntiRugAssessment(assessment)}${assessment.status === "unavailable" ? ". The feed remains visible; no swap was sent because the RugCheck report could not be verified." : ""}`
        );
      }
    }
    if (isSolanaTradeChain(chain)) {
      const buy = await executeJupiterSwap(wallet.encryptedPrivateKey, SOL_MINT, token.address, baseUnits(trader.solAmountTradePerPosition, SOL_DECIMALS), trader.statusDryRun, SOLANA_CHAIN_ID, undefined, (diagnostic) => jupiterDiagnostics.push(diagnostic));
      transactionConfirmed = !buy.dryRun;
      const receivedBaseUnits = orderAmount(buy.order);
      const receivedTokens = receivedBaseUnits / 10 ** decimals;
      if (!Number.isFinite(receivedTokens) || receivedTokens <= 0) throw new Error("Jupiter returned zero token amount");
      const tokenPrice = trader.solAmountTradePerPosition / receivedTokens;
      const txHash = buy.signature ?? (buy.requestId ? `DRY_RUN:${buy.requestId}` : undefined);
      await createTradePosition({ chain, txHash, telegramId, amountSol: trader.solAmountTradePerPosition, amountNative: trader.solAmountTradePerPosition, nativeSymbol: "SOL", tokenPrice, tokenSymbol: token.symbol, tokenAddress: token.address, tokenAmount: receivedTokens, tokenDecimals: decimals });
      console.log(`[SOL:Jupiter] BUY ${trader.statusDryRun ? "DRY-RUN" : "LIVE"} | user=${telegramId} | token=${token.address}`);
      if (!throwOnFailure) {
        await notifyAutoTradeResult(telegramId, {
          operation: "BUY",
          tokenAddress: token.address,
          tokenSymbol: token.symbol,
          status: trader.statusDryRun ? "DRY_RUN" : "SUCCESS",
          diagnostics: jupiterDiagnostics
        });
      }
      return buy;
    }
    const buy = await executeRobinhoodSwap({ inputToken: "0x0000000000000000000000000000000000000000", outputToken: token.address, amountBaseUnits: baseUnits(trader.ethAmountTradePerPosition, 18), walletAddress: wallet.walletAddress, encryptedPrivateKey: wallet.encryptedPrivateKey, dryRun: trader.statusDryRun });
    transactionConfirmed = !buy.dryRun;
    const receivedTokens = Number(buy.outputAmount ?? "0") / 10 ** decimals;
    if (!Number.isFinite(receivedTokens) || receivedTokens <= 0) throw new Error("Uniswap returned no output token amount");
    const tokenPrice = trader.ethAmountTradePerPosition / receivedTokens;
    await createTradePosition({ chain, txHash: buy.signature ?? buy.requestId, amountSol: trader.ethAmountTradePerPosition, amountNative: trader.ethAmountTradePerPosition, nativeSymbol: "ETH", telegramId, tokenPrice, tokenSymbol: token.symbol, tokenAddress: token.address, tokenAmount: receivedTokens, tokenDecimals: decimals });
    if (!throwOnFailure) {
      await notifyAutoTradeResult(telegramId, {
        operation: "BUY",
        tokenAddress: token.address,
        tokenSymbol: token.symbol,
        status: trader.statusDryRun ? "DRY_RUN" : "SUCCESS",
        diagnostics: [],
        summary: `Robinhood / Uniswap output amount: ${buy.outputAmount ?? "not reported"} base units; transaction: ${buy.signature ?? buy.requestId ?? "not reported"}.`
      });
    }
    return buy as unknown as Awaited<ReturnType<typeof executeJupiterSwap>>;
  } catch (error) {
    if (solBalanceKey && solBalanceBeforeBuy !== undefined && /insufficient lamports|insufficient funds/i.test(formatAutoTradeError(error))) {
      insufficientSolBalanceByWallet.set(solBalanceKey, {
        balance: solBalanceBeforeBuy,
        positionSize: trader.solAmountTradePerPosition
      });
    }
    if (error instanceof AntiRugBlockedError) {
      console.warn(`Auto-buy blocked by Anti-Rug | user=${telegramId} | token=${token.address} | ${error.message}`);
      if (!throwOnFailure) {
        await notifyAutoTradeResult(telegramId, {
          operation: "BUY",
          tokenAddress: token.address,
          tokenSymbol: token.symbol,
          status: "BLOCKED",
          diagnostics: [],
          summary: error.message
        });
      }
      if (throwOnFailure) throw error;
      return;
    }
    console.error(`Auto-trade BUY failed | user=${telegramId} | token=${token.address}:`, error);
    if (!throwOnFailure) await notifyTradeFailureOnce(`BUY:${telegramId}:${token.address}`, "BUY", telegramId, token.address, token.symbol, error, jupiterDiagnostics, transactionConfirmed);
    if (throwOnFailure) throw error;
  } finally {
    tokenLocks.delete(lockKey);
  }
}

export async function handleTokenForAutoTrade(token: AutoTradeToken, stage: "completed" | "unbounded", recipientIds?: readonly number[]): Promise<void> {
  const allowedRecipients = recipientIds ? new Set(recipientIds.map(String)) : undefined;
  const traders = await listAutoTradeConfigs();
  await forEachConcurrent(traders, AUTO_TRADE_CONCURRENCY, async (trader) => {
    try {
      if (allowedRecipients && !allowedRecipients.has(trader.telegramId.toString())) return;
      const feed = await getUserFeedConfig(Number(trader.telegramId));
      if (!passesFeedFilters(feed, token, stage)) return;
      if (!isSolanaTradeChain(token.chain ?? config.GMGN_CHAIN)) return;
      await openForUser(token, trader, false, feed);
    } catch (error) {
      console.error(`Auto-trade candidate processing failed | user=${trader.telegramId} | token=${token.address}:`, error);
    }
  });
}

export async function manualBuyForUser(tokenAddress: string, telegramId: number): Promise<Awaited<ReturnType<typeof executeJupiterSwap>>> {
  const trader = await getTraderConfig(telegramId);
  const feed = await getUserFeedConfig(telegramId);
  const token: UnboundedDiscoveredToken = {
    address: tokenAddress,
    chain: selectedTradeChain(feed.chain),
    launchpad: "unknown",
    progress: 0,
    tokenCreatedAt: new Date(),
    rawData: {}
  };
  const result = await openForUser(token, trader, true);
  if (!result) throw new Error("Manual BUY did not produce a transaction");
  return result;
}

async function sellPosition(position: Awaited<ReturnType<typeof listOpenTradePositions>>[number], trader: Awaited<ReturnType<typeof listAutoTradeConfigs>>[number], user: NonNullable<Awaited<ReturnType<typeof getTelegramUser>>>, diagnostics: JupiterSwapDiagnostic[], executionState: { confirmed: boolean }, minimumProceeds?: number, currentPriceSol?: number, minimumProceedsBaseUnits?: bigint): Promise<void> {
  const amountTokens = fullPositionSellAmount(position.tokenAmount);
  if (!isSolanaTradeChain(position.chain)) {
    const wallet = await getActiveWallet(Number(position.telegramId), "ROBINHOOD");
    if (!wallet) throw new Error("A legacy EVM trading wallet is not configured");
    const sell = await executeRobinhoodSwap({ inputToken: position.tokenAddress, outputToken: "0x0000000000000000000000000000000000000000", amountBaseUnits: baseUnits(amountTokens, position.tokenDecimals), walletAddress: wallet.walletAddress, encryptedPrivateKey: wallet.encryptedPrivateKey, dryRun: trader.statusDryRun, ...(minimumProceeds !== undefined ? { minimumOutputAmount: baseUnits(minimumProceeds, 18) } : {}) });
    executionState.confirmed = !sell.dryRun;
    const proceeds = Number(sell.outputAmount ?? "0") / 1e18;
    const txHash = sell.signature ?? sell.requestId;
    if (trader.statusDryRun) {
      blockedAutomaticSells.add(position.id);
      console.log(`[Legacy EVM] SELL DRY-RUN | user=${position.telegramId} | token=${position.tokenAddress} | proceeds=${proceeds} ETH`);
      await notifyAutoTradeResult(position.telegramId, {
        operation: "SELL",
        tokenAddress: position.tokenAddress,
        tokenSymbol: position.tokenSymbol ?? undefined,
        status: "DRY_RUN",
        diagnostics: [],
        summary: `Robinhood / Uniswap estimated output: ${sell.outputAmount ?? "not reported"} base units; request: ${txHash ?? "not reported"}.`
      });
      return;
    }
    await updateTradePosition(position.id, { tokenAmount: 0, takeProfit2Sol: proceeds, takeProfit2Executed: true, takeProfit2TxHash: txHash, lastPriceAt: new Date(), status: "CLOSE" });
    console.log(`[EVM:4663:Uniswap] SELL ${trader.statusDryRun ? "DRY-RUN" : "LIVE"} | user=${position.telegramId} | token=${position.tokenAddress} | proceeds=${proceeds} ETH`);
    await notifyAutoTradeResult(position.telegramId, {
      operation: "SELL",
      tokenAddress: position.tokenAddress,
      tokenSymbol: position.tokenSymbol ?? undefined,
      status: "SUCCESS",
      diagnostics: [],
      summary: `Robinhood / Uniswap output amount: ${sell.outputAmount ?? "not reported"} base units; transaction: ${txHash ?? "not reported"}.`
    });
    return;
  }
  const activeWallet = await getActiveWallet(Number(position.telegramId), "SOLANA");
  if (!activeWallet) throw new Error("A Solana trading wallet is not configured");
  const sell = await executeJupiterSwap(activeWallet.encryptedPrivateKey, position.tokenAddress, SOL_MINT, baseUnits(amountTokens, position.tokenDecimals), trader.statusDryRun, SOLANA_CHAIN_ID, minimumProceedsBaseUnits ?? (minimumProceeds !== undefined ? baseUnits(minimumProceeds, SOL_DECIMALS) : undefined), (diagnostic) => diagnostics.push(diagnostic));
  executionState.confirmed = !sell.dryRun;
  const proceeds = orderAmount(sell.order) / 10 ** SOL_DECIMALS;
  const txHash = sell.signature ?? (sell.requestId ? `DRY_RUN:${sell.requestId}` : undefined);
  if (trader.statusDryRun) {
    blockedAutomaticSells.add(position.id);
    console.log(`[SOL:Jupiter] SELL DRY-RUN | user=${position.telegramId} | token=${position.tokenAddress} | proceeds=${proceeds} SOL`);
    await notifyAutoTradeResult(position.telegramId, {
      operation: "SELL",
      tokenAddress: position.tokenAddress,
      tokenSymbol: position.tokenSymbol ?? undefined,
      status: "DRY_RUN",
      diagnostics
    });
    return;
  }
  await updateTradePosition(position.id, { tokenAmount: 0, takeProfit2Sol: proceeds, takeProfit2Executed: true, takeProfit2TxHash: txHash, currentPriceSol: currentPriceSol ?? position.currentPriceSol ?? undefined, lastPriceAt: new Date(), status: "CLOSE" });
  console.log(`Auto-trade ${trader.statusDryRun ? "DRY-RUN" : "SELL"} FULL POSITION | user=${position.telegramId} | token=${position.tokenAddress} | proceeds=${proceeds} SOL`);
  await notifyAutoTradeResult(position.telegramId, {
    operation: "SELL",
    tokenAddress: position.tokenAddress,
    tokenSymbol: position.tokenSymbol ?? undefined,
    status: "SUCCESS",
    diagnostics
  });
}

async function attemptAutomaticSell(position: Awaited<ReturnType<typeof listOpenTradePositions>>[number], trader: Awaited<ReturnType<typeof listAutoTradeConfigs>>[number], user: NonNullable<Awaited<ReturnType<typeof getTelegramUser>>>, minimumProceeds?: number, currentPriceSol?: number, minimumProceedsBaseUnits?: bigint, retryEveryPoll = false): Promise<void> {
  if (blockedAutomaticSells.has(position.id) || positionLocks.has(position.id)) return;
  const retryAt = automaticSellRetryAt.get(position.id) ?? 0;
  if (Date.now() < retryAt) return;
  positionLocks.add(position.id);
  const jupiterDiagnostics: JupiterSwapDiagnostic[] = [];
  const executionState = { confirmed: false };
  try {
    await sellPosition(position, trader, user, jupiterDiagnostics, executionState, minimumProceeds, currentPriceSol, minimumProceedsBaseUnits);
    automaticSellRetryAt.delete(position.id);
    retryThresholdSellEveryPoll.delete(position.id);
  } catch (error) {
    automaticSellRetryAt.set(position.id, Date.now() + (isJupiterSellProfitGuardError(error) || retryEveryPoll ? POSITION_POLL_MS : 30_000));
    if (retryEveryPoll) retryThresholdSellEveryPoll.add(position.id);
    await notifyTradeFailureOnce(`SELL:${position.telegramId}:${position.id}`, "SELL", position.telegramId, position.tokenAddress, position.tokenSymbol, error, jupiterDiagnostics, executionState.confirmed);
    throw error;
  } finally {
    positionLocks.delete(position.id);
  }
}

export async function manualSellForUser(tokenAddress: string, telegramId: number): Promise<Awaited<ReturnType<typeof executeJupiterSwap>>> {
  const user = await getTelegramUser(telegramId);
  if (!user) throw new Error("User wallet is not registered");
  const wallet = await getActiveWallet(telegramId, "SOLANA");
  if (!wallet) throw new Error("A Solana trading wallet is not configured");
  const feed = await getUserFeedConfig(telegramId);
  const chain = selectedTradeChain(feed.chain);
  if (!isSolanaTradeChain(chain)) throw new Error(`Manual SELL adapter is not configured for chain ${chain}`);
  const positions = (await listOpenTradePositions(telegramId, chain)).filter((position) => position.tokenAddress === tokenAddress);
  if (!positions.length) throw new Error("There is no open position for this contract address");
  const mint = new PublicKey(tokenAddress);
  const accounts = await solanaConnection.getParsedTokenAccountsByOwner(new PublicKey(wallet.walletAddress), { mint });
  const balance = accounts.value.reduce((total, account) => {
    const info = account.account.data.parsed.info as { tokenAmount?: { amount?: string; decimals?: number } };
    return total + BigInt(info.tokenAmount?.amount ?? "0");
  }, 0n);
  if (balance <= 0n) throw new Error("The wallet token balance is zero");
  const decimals = accounts.value[0]?.account.data.parsed.info.tokenAmount.decimals;
  if (typeof decimals !== "number") throw new Error("Decimal token tidak tersedia");
  const trader = await getTraderConfig(telegramId);
  const sell = await executeJupiterSwap(wallet.encryptedPrivateKey, tokenAddress, SOL_MINT, balance, trader.statusDryRun, SOLANA_CHAIN_ID);
  const proceeds = orderAmount(sell.order) / 10 ** SOL_DECIMALS;
  const txHash = sell.signature ?? (sell.requestId ? `DRY_RUN:${sell.requestId}` : undefined);
  if (!trader.statusDryRun) {
    for (const position of positions) {
      await updateTradePosition(position.id, { tokenAmount: 0, takeProfit2Sol: proceeds, takeProfit2Executed: true, takeProfit2TxHash: txHash, lastPriceAt: new Date(), status: "CLOSE" });
    }
  }
  console.log(`Manual SELL ${trader.statusDryRun ? "DRY-RUN" : "SUCCESS"} | user=${telegramId} | token=${tokenAddress} | amountBaseUnits=${balance.toString()}`);
  return sell;
}

export async function getPositionMarketValue(position: Awaited<ReturnType<typeof listOpenTradePositions>>[number]): Promise<{ currentPrice: number; nativeValue: number; nativeSymbol: string; quotedNativeBaseUnits: bigint; nativeDecimals: number }> {
  if (position.tokenAmount <= 0) throw new Error("Open position has no token amount");
  let quotedNativeBaseUnits: bigint;
  const nativeDecimals = isSolanaTradeChain(position.chain) ? SOL_DECIMALS : 18;
  const nativeSymbol = position.nativeSymbol ?? (isSolanaTradeChain(position.chain) ? "SOL" : "ETH");
  if (isSolanaTradeChain(position.chain)) {
    const quote = await getJupiterQuote(position.tokenAddress, SOL_MINT, baseUnits(position.tokenAmount, position.tokenDecimals));
    if (!quote.outputAmount || !/^\d+$/.test(quote.outputAmount)) throw new Error("Jupiter returned no valid sale quote amount");
    quotedNativeBaseUnits = BigInt(quote.outputAmount);
  } else {
    const wallet = await getActiveWallet(Number(position.telegramId), "ROBINHOOD");
    if (!wallet) throw new Error("A legacy EVM trading wallet is not configured");
    const output = await getRobinhoodSellQuote(position.tokenAddress, baseUnits(position.tokenAmount, position.tokenDecimals), wallet.walletAddress);
    quotedNativeBaseUnits = BigInt(output);
  }
  if (quotedNativeBaseUnits <= 0n) throw new Error("Sale quote returned zero native output");
  const nativeValue = Number(quotedNativeBaseUnits) / 10 ** nativeDecimals;
  return { currentPrice: nativeValue / position.tokenAmount, nativeValue, nativeSymbol, quotedNativeBaseUnits, nativeDecimals };
}

export type ManualCloseResult = {
  dryRun: boolean;
  signature?: string;
  requestId?: string;
  proceeds: number;
  nativeSymbol: string;
};

export type ManualClosePreview = {
  estimatedProceeds?: number;
  estimatedPnl?: number;
  pnlPercent?: number;
  nativeSymbol: string;
  basisVerified: boolean;
  quoteError?: string;
};

export async function getManualClosePreview(positionId: string, telegramId: number): Promise<ManualClosePreview> {
  const position = await findOpenTradePositionById(telegramId, positionId);
  if (!position) throw new Error("This open position was not found for your Telegram account");
  if (!isSolanaTradeChain(position.chain)) throw new Error("Manual close to SOL is available only for Solana and Stonk positions");

  let costBasis = resolvePositionCostBasis(position.amountNative, position.amountSol);
  let realizedProceeds = (position.takeProfit1Sol ?? 0) + (position.takeProfit2Sol ?? 0);
  let basisVerified = false;
  if (position.txHash && !position.txHash.startsWith("DRY_RUN:")) {
    try {
      const cashFlow = await getSolanaPositionCashFlow(position);
      costBasis = Number(cashFlow.entryCostLamports) / 1e9;
      realizedProceeds = Number(cashFlow.realizedProceedsLamports) / 1e9;
      basisVerified = true;
    } catch (error) {
      console.error(`Manual close PnL basis verification failed | user=${telegramId} | position=${position.id}:`, error);
    }
  }

  try {
    const marketValue = await getPositionMarketValue(position);
    const pnl = calculatePositionPnl(marketValue.nativeValue, realizedProceeds, costBasis);
    return {
      estimatedProceeds: marketValue.nativeValue,
      estimatedPnl: pnl?.amount,
      pnlPercent: pnl?.percent,
      nativeSymbol: marketValue.nativeSymbol,
      basisVerified
    };
  } catch (error) {
    return {
      nativeSymbol: position.nativeSymbol ?? "SOL",
      basisVerified,
      quoteError: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function manualClosePosition(positionId: string, telegramId: number): Promise<ManualCloseResult> {
  const position = await findOpenTradePositionById(telegramId, positionId);
  if (!position) throw new Error("This open position was not found for your Telegram account");
  if (!isSolanaTradeChain(position.chain)) throw new Error("Manual close to SOL is available only for Solana and Stonk positions");
  if (positionLocks.has(position.id)) throw new Error("A transaction is already being processed for this position");
  positionLocks.add(position.id);
  try {
    const wallet = await getActiveWallet(telegramId, "SOLANA");
    if (!wallet) throw new Error("A Solana trading wallet is not configured");
    const mint = new PublicKey(position.tokenAddress);
    const accounts = await solanaConnection.getParsedTokenAccountsByOwner(new PublicKey(wallet.walletAddress), { mint });
    const tokenBalance = accounts.value.reduce((total, account) => {
      const info = account.account.data.parsed.info as { tokenAmount?: { amount?: string } };
      return total + BigInt(info.tokenAmount?.amount ?? "0");
    }, 0n);
    const amountToSell = baseUnits(position.tokenAmount, position.tokenDecimals);
    if (tokenBalance < amountToSell) throw new Error("Active Solana wallet has less than this position's recorded token amount; no swap was sent");

    const trader = await getTraderConfig(telegramId);
    const sell = await executeJupiterSwap(wallet.encryptedPrivateKey, position.tokenAddress, SOL_MINT, amountToSell, trader.statusDryRun, SOLANA_CHAIN_ID);
    const proceeds = orderAmount(sell.order) / 10 ** SOL_DECIMALS;
    if (!trader.statusDryRun) {
      const txHash = sell.signature ?? (sell.requestId ? `DRY_RUN:${sell.requestId}` : undefined);
      await updateTradePosition(position.id, {
        tokenAmount: 0,
        takeProfit2Sol: proceeds,
        takeProfit2Executed: true,
        takeProfit2TxHash: txHash,
        lastPriceAt: new Date(),
        status: "CLOSE"
      });
    }
    return { dryRun: trader.statusDryRun, signature: sell.signature, requestId: sell.requestId, proceeds, nativeSymbol: "SOL" };
  } finally {
    positionLocks.delete(position.id);
  }
}

async function monitorPosition(position: Awaited<ReturnType<typeof listOpenTradePositions>>[number], trader: Awaited<ReturnType<typeof listAutoTradeConfigs>>[number], user: NonNullable<Awaited<ReturnType<typeof getTelegramUser>>>): Promise<void> {
  if (position.tokenAmount <= 0) return;
  const marketValue = await getPositionMarketValue(position);
  const isSolanaPosition = isSolanaTradeChain(position.chain);
  if (isSolanaPosition && trader.autoSellMcapDecreasePercent > 0
    && fallsBelowEntryPriceDecrease(position.tokenPrice, marketValue.currentPrice, trader.autoSellMcapDecreasePercent)) {
    console.log(`Auto-sell maximum-loss threshold reached | chain=${position.chain} | user=${position.telegramId} | token=${position.tokenAddress} | entryPrice=${position.tokenPrice} ${marketValue.nativeSymbol} | currentQuotePrice=${marketValue.currentPrice} ${marketValue.nativeSymbol} | maximumLoss=${trader.autoSellMcapDecreasePercent}% | market execution may exceed configured loss`);
    if (trader.statusDryRun) await updateTradePosition(position.id, { currentPriceSol: marketValue.currentPrice, lastPriceAt: new Date() });
    retryThresholdSellEveryPoll.add(position.id);
    await attemptAutomaticSell(position, trader, user, undefined, marketValue.currentPrice, undefined, true);
    retryThresholdSellEveryPoll.delete(position.id);
    return;
  }
  let remainingCostBasisBaseUnits: bigint;
  if (isSolanaPosition && !trader.statusDryRun) {
    remainingCostBasisBaseUnits = (await getSolanaPositionCashFlow(position)).remainingCostBasisLamports;
  } else {
    const costBasis = resolvePositionCostBasis(position.amountNative, position.amountSol);
    const alreadyRealized = (position.takeProfit1Sol ?? 0) + (position.takeProfit2Sol ?? 0);
    remainingCostBasisBaseUnits = baseUnits(Math.max(0, costBasis - alreadyRealized), marketValue.nativeDecimals);
  }
  const remainingCostBasis = Number(remainingCostBasisBaseUnits) / 10 ** marketValue.nativeDecimals;
  if (isSolanaPosition && trader.autoSellMcapIncreasePercent > 0
    && exceedsEntryPriceIncrease(position.tokenPrice, marketValue.currentPrice, trader.autoSellMcapIncreasePercent)) {
    const minimumNetProceedsBaseUnits = addProfitMargin(remainingCostBasisBaseUnits, trader.autoSellMcapIncreasePercent);
    console.log(`Auto-sell MCAP proxy and net-profit threshold reached | chain=${position.chain} | user=${position.telegramId} | token=${position.tokenAddress} | entryPrice=${position.tokenPrice} ${marketValue.nativeSymbol} | currentQuotePrice=${marketValue.currentPrice} ${marketValue.nativeSymbol} | targetProfit=${trader.autoSellMcapIncreasePercent}% | remainingCostBasis=${remainingCostBasis} ${marketValue.nativeSymbol}`);
    if (trader.statusDryRun) await updateTradePosition(position.id, { currentPriceSol: marketValue.currentPrice, lastPriceAt: new Date() });
    retryThresholdSellEveryPoll.add(position.id);
    await attemptAutomaticSell(position, trader, user, undefined, marketValue.currentPrice, minimumNetProceedsBaseUnits, true);
    retryThresholdSellEveryPoll.delete(position.id);
    return;
  }
  retryThresholdSellEveryPoll.delete(position.id);
  if (quoteExceedsBreakEven(marketValue.quotedNativeBaseUnits, remainingCostBasisBaseUnits)) {
    console.log(`Gross quote exceeds verified cash break-even | chain=${position.chain} | user=${position.telegramId} | token=${position.tokenAddress} | quote=${marketValue.nativeValue} ${marketValue.nativeSymbol} | remainingNetCost=${remainingCostBasis}`);
    if (trader.statusDryRun) await updateTradePosition(position.id, { currentPriceSol: marketValue.currentPrice, lastPriceAt: new Date() });
    await attemptAutomaticSell(position, trader, user, remainingCostBasis, marketValue.currentPrice, isSolanaPosition ? remainingCostBasisBaseUnits : undefined);
    return;
  }
  await updateTradePosition(position.id, { currentPriceSol: marketValue.currentPrice, lastPriceAt: new Date() });
}

async function pollOpenPositions(): Promise<void> {
  if (pollInProgress || Date.now() < positionPollRetryAt) return;
  pollInProgress = true;
  try {
    const traders = await listAutoTradeConfigs();
    const monitorJobs: Array<{
      trader: typeof traders[number];
      user: NonNullable<Awaited<ReturnType<typeof getTelegramUser>>>;
      position: Awaited<ReturnType<typeof listOpenTradePositions>>[number];
    }> = [];
    await forEachConcurrent(traders, AUTO_TRADE_CONCURRENCY, async (trader) => {
      try {
        const user = await getTelegramUser(Number(trader.telegramId));
        if (!user) return;
        const positions = await listOpenTradePositions(Number(trader.telegramId));
        for (const position of positions) monitorJobs.push({ trader, user, position });
      } catch (error) {
        console.error(`Auto-trade position lookup failed | user=${trader.telegramId}:`, error);
      }
    });
    await forEachConcurrent(monitorJobs, AUTO_TRADE_CONCURRENCY, async ({ trader, user, position }) => {
      if (Date.now() < (positionMonitorRetryAt.get(position.id) ?? 0)) return;
      try {
        await monitorPosition(position, trader, user);
        positionMonitorRetryAt.delete(position.id);
        positionMonitorFailures.delete(position.id);
      } catch (error) {
        const noAvailableRoute = isJupiterNoLiquidityError(error);
        const profitGuardBlocked = isJupiterSellProfitGuardError(error);
        const thresholdSell = retryThresholdSellEveryPoll.has(position.id);
        const failureCount = (positionMonitorFailures.get(position.id) ?? 0) + 1;
        positionMonitorFailures.set(position.id, failureCount);
        const retryDelay = thresholdSell || profitGuardBlocked
          ? POSITION_POLL_MS
          : Math.min(POSITION_MONITOR_RETRY_MS * 2 ** (failureCount - 1), MAX_POSITION_MONITOR_RETRY_MS);
        positionMonitorRetryAt.set(position.id, noAvailableRoute && !thresholdSell ? Number.MAX_SAFE_INTEGER : Date.now() + retryDelay);
        console.error(`Auto-trade monitor failed | user=${trader.telegramId} | position=${position.id}:`, error);
        await notifyTradeFailureOnce(`SELL:${position.telegramId}:${position.id}`, "SELL", position.telegramId, position.tokenAddress, position.tokenSymbol, error);
      }
    });
    positionPollFailures = 0;
    positionPollRetryAt = 0;
  } catch (error) {
    positionPollFailures += 1;
    const retryDelay = Math.min(
      POSITION_POLL_RETRY_MS * 2 ** (positionPollFailures - 1),
      MAX_POSITION_POLL_RETRY_MS
    );
    positionPollRetryAt = Date.now() + retryDelay;
    console.error(`Auto-trade position polling failed; retrying in ${retryDelay}ms:`, error);
  } finally {
    pollInProgress = false;
  }
}

export function startAutoTradeWorker(): NodeJS.Timeout {
  return setInterval(() => void pollOpenPositions(), POSITION_POLL_MS);
}