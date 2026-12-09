import { Bot, Context, InlineKeyboard, Keyboard } from "grammy";
import { config } from "./config.js";
import { addWallet, getActiveWallet, getTelegramUser, getTraderConfig, getUserFeedConfig, getWallet, hasNextPage, hasNextUnboundedPage, listOpenTradePositions, listTelegramUserIds, listTokens, listTopMentions, listUnboundedTokens, listWallets, registerChat, registerTelegramUser, setActiveWallet, tokenUrl, updateTraderConfig, updateUserFeedConfig } from "./repository.js";
import { exportPrivateKey, getRobinhoodBalance, getSolBalance, importWalletForChain, sendSol } from "./wallet.js";
import { encryptGmgnApiKey } from "./gmgn-credentials.js";
import { formatUserTradeError, getManualClosePreview, getPositionMarketValue, getSolanaPositionCashFlow, manualBuyForUser, manualClosePosition, manualSellForUser } from "./autotrade.js";
import { calculatePositionPnl, resolvePositionCostBasis } from "./trade-logic.js";
import type { TokenListItem, UnboundedTokenListItem } from "./types.js";
import { getFeedFilterDiagnostics, getFeedFilterRejections, type FeedFilterSettings } from "./feed-filters.js";
import { formatScreeningProgressMessage, formatScreeningStatus, type ScreeningStatusProgress, type ScreeningStatusReport } from "./screening-status.js";
import { formatAutoTradeNotification, type AutoTradeNotification } from "./trade-notification.js";

const bot = new Bot(config.TELEGRAM_BOT_TOKEN);
bot.catch((error) => {
  console.error("Telegram update handling failed:", error);
});
bot.use(async (ctx, next) => {
  if (ctx.chat) {
    try {
      await registerChat(ctx.chat.id);
    } catch (error) {
      console.error("Gagal mendaftarkan chat:", error);
    }
  }
  if (ctx.from) {
    try {
      await registerTelegramUser(ctx.from.id, ctx.from.username);
    } catch (error) {
      console.error("Gagal mendaftarkan user Telegram:", error);
    }
  }
  await next();
});
const dateFormatter = new Intl.DateTimeFormat("en-US", { dateStyle: "short", timeStyle: "short", timeZone: "UTC" });
let latestScreeningStatus = "Screening has not started yet.";
let latestScreeningReport: ScreeningStatusReport | undefined;
let latestScreeningProgress: ScreeningStatusProgress | undefined;
// Chat is waiting to type a minimum-volume number after tapping "Token terbaru" or "Good Unbounded Token".
const pendingVolumeInput = new Map<number, "latest" | "unbounded">();
const pendingWalletSend = new Set<number>();
const pendingWalletImport = new Map<number, "SOLANA" | "ROBINHOOD">();
const pendingGmgnApiKey = new Set<number>();
const pendingWalletSendSelection = new Map<number, string>();
type TraderConfigField = "solAmountTradePerPosition" | "ethAmountTradePerPosition" | "maxTradePositions" | "autoSellMcapIncreasePercent" | "autoSellMcapDecreasePercent" | "heliusApiKey";
const pendingTraderConfig = new Map<number, TraderConfigField>();
const feedConfigFields = ["completedTypes", "completedLimit", "completedMaxBundlerRate", "completedMaxBondingAgeHours", "completedMinTokenAgeHours", "completedMaxTokenAgeHours", "completedMinXMentions", "completedMaxXMentions", "completedMinMarketCap", "completedMaxMarketCap", "completedMinVolume24h", "completedMinHolderCount", "antiRugMaxTop10HolderPercent", "antiRugMinLiquidityLockPercent", "unboundedTypes", "unboundedLimit", "unboundedMaxBundlerRate", "unboundedMaxRugRatio", "unboundedMinVolume24h", "unboundedMinTokenAgeHours", "unboundedMaxTokenAgeHours", "unboundedMinXMentions", "unboundedMaxXMentions", "unboundedMinMarketCap", "unboundedMaxMarketCap", "unboundedMinBondingCurveProgressPercent", "unboundedMinHolderCount"] as const;
type FeedConfigField = typeof feedConfigFields[number];
const pendingFeedConfig = new Map<number, FeedConfigField>();
const feedConfigFieldLabels: Partial<Record<FeedConfigField, string>> = {
  completedMinTokenAgeHours: "Minimum token age since creation (bonding curve, hours)",
  completedMinMarketCap: "Minimum mcap (bonding curve)",
  completedMaxMarketCap: "Maximum mcap (bonding curve)",
  completedMinVolume24h: "Minimum 24h volume (completed, USD)",
  completedMinHolderCount: "Minimum holders (completed, GMGN)",
  antiRugMaxTop10HolderPercent: "Anti-Rug: maximum Top 10 holders (%)",
  antiRugMinLiquidityLockPercent: "Anti-Rug: minimum LP lock (%)",
  completedMinXMentions: "Minimum X mentions (completed, GMGN)",
  completedMaxXMentions: "Maximum X mentions (completed, GMGN)",
  unboundedMinTokenAgeHours: "Minimum token age since creation (unbonding curve, hours)",
  unboundedMinMarketCap: "Minimum mcap (unbonding curve)",
  unboundedMaxMarketCap: "Maximum mcap (unbonding curve)",
  unboundedMinBondingCurveProgressPercent: "Minimum bonding curve progress (unbonded, %)",
  unboundedMinHolderCount: "Minimum holders (unbonded, GMGN)",
  unboundedMinXMentions: "Minimum X mentions (unbounded, GMGN)",
  unboundedMaxXMentions: "Maximum X mentions (unbounded, GMGN)"
};
const FEED_CHAINS = ["SOLANA"] as const;
const menuKeyboard = new Keyboard()
  .text("📡 Latest Tokens")
  .text("📚 All Tokens")
  .row()
  .text("🔥 Top X Mentions")
  .text("📊 Screening Status")
  .row()
  .text("🚀 Unbounded Feed")
  .row()
  .text("👛 Wallets")
  .row()
  .text("⚙️ Trade Config")
  .row()
  .text("📈 Open Positions")
  .row()
  .text("🧩 Feed Config")
  .resized()
  .persistent();
const SCREENING_STATUS_REFRESH_MS = 10_000;
type ScreeningStatusWatcher = {
  key: string;
  userId: number;
  chatId: number;
  messageId: number;
  feed: FeedFilterSettings;
  lastText: string;
};
const screeningStatusWatchers = new Map<string, ScreeningStatusWatcher>();
let screeningStatusRefreshTimer: NodeJS.Timeout | undefined;
let screeningStatusRefreshRunning = false;
let screeningStatusRetryDelay = SCREENING_STATUS_REFRESH_MS;

function telegramErrorCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("error_code" in error)) return undefined;
  return typeof error.error_code === "number" ? error.error_code : undefined;
}

function telegramRetryAfterMs(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("parameters" in error)) return undefined;
  const parameters = error.parameters;
  if (typeof parameters !== "object" || parameters === null || !("retry_after" in parameters)) return undefined;
  return typeof parameters.retry_after === "number" ? parameters.retry_after * 1000 : undefined;
}

function screeningStatusText(watcher: ScreeningStatusWatcher): string {
  if (latestScreeningProgress) {
    return formatScreeningProgressMessage(latestScreeningProgress, watcher.feed, watcher.userId);
  }
  if (latestScreeningReport) {
    const messages = formatScreeningStatus(latestScreeningReport, watcher.feed, watcher.userId);
    return messages.length > 1
      ? `${messages[0]}\n\nBuka Status Screening lagi untuk melihat seluruh rincian.`
      : messages[0] ?? latestScreeningStatus;
  }
  return latestScreeningStatus;
}

function scheduleScreeningStatusRefresh(delayMs = SCREENING_STATUS_REFRESH_MS, replaceTimer = false): void {
  if (!screeningStatusWatchers.size || screeningStatusRefreshRunning) return;
  if (screeningStatusRefreshTimer) {
    if (!replaceTimer) return;
    clearTimeout(screeningStatusRefreshTimer);
  }
  screeningStatusRefreshTimer = setTimeout(() => {
    screeningStatusRefreshTimer = undefined;
    void refreshScreeningStatusMessages().catch((error) => console.error("Screening status message refresh failed:", error));
  }, delayMs);
  screeningStatusRefreshTimer.unref();
}

async function refreshScreeningStatusMessages(): Promise<void> {
  if (screeningStatusRefreshRunning || !screeningStatusWatchers.size) return;
  screeningStatusRefreshRunning = true;
  const progressAtStart = latestScreeningProgress;
  const reportAtStart = latestScreeningReport;
  const statusAtStart = latestScreeningStatus;
  let retryNeeded = false;
  const completedWatcherKeys = new Set<string>();
  const permanentFailureKeys = new Set<string>();
  try {
    for (const watcher of screeningStatusWatchers.values()) {
      const text = screeningStatusText(watcher);
      let retryCurrentWatcher = false;
      if (text !== watcher.lastText) {
        try {
          await bot.api.editMessageText(watcher.chatId, watcher.messageId, text);
          watcher.lastText = text;
        } catch (error) {
          console.error(`Could not update screening status message for user ${watcher.userId}:`, error);
          const errorCode = telegramErrorCode(error);
          if (errorCode !== undefined && errorCode >= 400 && errorCode < 500 && errorCode !== 429) {
            permanentFailureKeys.add(watcher.key);
          } else {
            retryNeeded = true;
            retryCurrentWatcher = true;
            screeningStatusRetryDelay = Math.max(
              SCREENING_STATUS_REFRESH_MS,
              telegramRetryAfterMs(error) ?? SCREENING_STATUS_REFRESH_MS
            );
          }
        }
      }
      if (!progressAtStart && !retryCurrentWatcher) completedWatcherKeys.add(watcher.key);
    }
  } finally {
    screeningStatusRefreshRunning = false;
  }

  for (const key of permanentFailureKeys) screeningStatusWatchers.delete(key);
  const stateChanged = progressAtStart !== latestScreeningProgress
    || reportAtStart !== latestScreeningReport
    || statusAtStart !== latestScreeningStatus;
  if (stateChanged) {
    screeningStatusRetryDelay = SCREENING_STATUS_REFRESH_MS;
    scheduleScreeningStatusRefresh(0, true);
  } else if (progressAtStart) {
    scheduleScreeningStatusRefresh(screeningStatusRetryDelay, true);
    screeningStatusRetryDelay = SCREENING_STATUS_REFRESH_MS;
  } else {
    for (const key of completedWatcherKeys) screeningStatusWatchers.delete(key);
    if (retryNeeded) scheduleScreeningStatusRefresh(screeningStatusRetryDelay, true);
  }
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}

// "sampai detik ini" means the elapsed time must be computed live at render time, not stored.
function formatElapsed(from: Date, now: Date): string {
  const totalMinutes = Math.max(0, Math.floor((now.getTime() - from.getTime()) / 60000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} day${days === 1 ? "" : "s"}`);
  if (days > 0 || hours > 0) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  return `${parts.join(" ")} ago`;
}

function formatVolume(volume: number | null | undefined): string {
  return volume === null || volume === undefined ? "-" : volume.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function formatNativeAmount(amount: number | undefined): string {
  if (amount === undefined || !Number.isFinite(amount)) return "Unavailable";
  if (amount !== 0 && Math.abs(amount) < 1e-12) return amount.toExponential(6);
  return amount.toLocaleString("en-US", { maximumFractionDigits: 12 });
}

function selectedFeedSource(): string {
  return "SOLANA";
}

function displayChain(chain?: string, launchpad?: string): string {
  if (launchpad === "stonkfun" || chain === "stonk" || chain === "STONK") return "SOLANA";
  if (chain === config.ROBINHOOD_GMGN_CHAIN) return "Legacy EVM";
  return "SOLANA";
}

function tokenLinkLabel(launchpad?: string): string {
  if (launchpad === "stonkfun") return "Open on StonkFun";
  if (launchpad === "pumpfun") return "Open on Pump.fun";
  return "View on Solscan";
}

// Telegram's HTML subset has no <table>; a <pre> block of aligned "label : value" lines is the closest table-like rendering.
// Address is kept in its own <code> span (outside the <pre> table) so tap-to-copy copies only the full contract address.
function renderFeedFilterChecks(
  feed: FeedFilterSettings,
  token: TokenListItem | UnboundedTokenListItem,
  stage: "completed" | "unbounded",
  now: Date
): string {
  const statusIcons = { fail: "🔴", pass: "🟢", "not-evaluated": "⏭️", info: "ℹ️" };
  const rows = getFeedFilterDiagnostics(feed, token, stage, now)
    .map((item) => `${statusIcons[item.status]} ${item.name}: ${item.actual} | ${item.requirement}`)
    .join("\n");
  return `<b>Feed filter checks</b>\n<pre>${escapeHtml(rows)}</pre>`;
}

function renderTokenRow(token: TokenListItem, now: Date, feed?: FeedFilterSettings): string {
  const label = token.symbol ?? token.name ?? token.address.slice(0, 8);
  const fields: [string, string][] = [
    ["Chain", displayChain(token.chain, token.launchpad)],
    ["Symbol", label],
    ["Reached 100%", `${dateFormatter.format(token.bondingAt)} UTC`],
    ["Token age", formatElapsed(token.tokenCreatedAt, now)],
    ["Rug ratio", token.rugRatio !== undefined ? token.rugRatio.toFixed(3) : "-"],
    ["Market Cap (USD)", formatVolume(token.marketCap)],
    ["ATH Market Cap (USD)", formatVolume(token.athMarketCap)],
    ["Volume 24h (USD)", formatVolume(token.jumlah_volume)],
    ["X mentions", String(token.xMentionCount ?? "-")]
  ];
  const labelWidth = Math.max(...fields.map(([key]) => key.length));
  const table = fields.map(([key, value]) => `${key.padEnd(labelWidth)} : ${value}`).join("\n");
  const filterChecks = feed ? `\n\n${renderFeedFilterChecks(feed, token, "completed", now)}` : "";
  return `<pre>${escapeHtml(table)}</pre>${filterChecks}\nAddress: <code>${escapeHtml(token.address)}</code>\n<a href="${escapeHtml(token.pumpUrl)}">${tokenLinkLabel(token.launchpad)}</a>`;
}

function render(tokens: TokenListItem[], title: string, feed?: FeedFilterSettings): string {
  if (!tokens.length) return `${escapeHtml(title)}\n\nNo tokens stored.`;
  const now = new Date();
  const legend = feed ? "\n🔴 fails · 🟢 passes · ⏭️ not checked · ℹ️ informational" : "";
  return `${escapeHtml(title)}${legend}\n\n${tokens.map((token, index) => `${index + 1}. ${renderTokenRow(token, now, feed)}`).join("\n\n")}`;
}

// Good Unbounded Token: bonding curve not yet 100%, but dex paid, bundler <= 20%, organic, low rug risk.
function renderUnboundedTokenRow(token: UnboundedTokenListItem, now: Date, feed?: FeedFilterSettings): string {
  const label = token.symbol ?? token.name ?? token.address.slice(0, 8);
  const fields: [string, string][] = [
    ["Chain", displayChain(token.chain, token.launchpad)],
    ["Symbol", label],
    ["Progress", `${(token.progress * 100).toFixed(1)}%`],
    ["Rug ratio", token.rugRatio !== undefined ? token.rugRatio.toFixed(3) : "-"],
    ["Market Cap (USD)", formatVolume(token.marketCap)],
    ["ATH Market Cap (USD)", formatVolume(token.athMarketCap)],
    ["Detected at", `${dateFormatter.format(token.createdAt)} UTC`],
    ["Token age", formatElapsed(token.tokenCreatedAt, now)],
    ["Volume 24h (USD)", formatVolume(token.jumlah_volume)],
    ["X mentions", String(token.xMentionCount ?? "-")]
  ];
  const labelWidth = Math.max(...fields.map(([key]) => key.length));
  const table = fields.map(([key, value]) => `${key.padEnd(labelWidth)} : ${value}`).join("\n");
  const filterChecks = feed ? `\n\n${renderFeedFilterChecks(feed, token, "unbounded", now)}` : "";
  return `<pre>${escapeHtml(table)}</pre>${filterChecks}\nAddress: <code>${escapeHtml(token.address)}</code>\n<a href="${escapeHtml(token.pumpUrl)}">${tokenLinkLabel(token.launchpad)}</a>`;
}

function renderUnbounded(tokens: UnboundedTokenListItem[], title: string, feed?: FeedFilterSettings): string {
  if (!tokens.length) return `${escapeHtml(title)}\n\nNo tokens stored.`;
  const now = new Date();
  const legend = feed ? "\n🔴 fails · 🟢 passes · ⏭️ not checked · ℹ️ informational" : "";
  return `${escapeHtml(title)}${legend}\n\n${tokens.map((token, index) => `${index + 1}. ${renderUnboundedTokenRow(token, now, feed)}`).join("\n\n")}`;
}

function isCompletedToken(item: TokenListItem | UnboundedTokenListItem): item is TokenListItem {
  return "bondingAt" in item;
}

// Point 2: renders the combined Token + TokenUnboundedFilter "Top mention X" list, dispatching per item type.
function renderTopMentions(items: Array<TokenListItem | UnboundedTokenListItem>, title: string): string {
  if (!items.length) return `${escapeHtml(title)}\n\nNo tokens stored.`;
  const now = new Date();
  return `${escapeHtml(title)}\n\n${items.map((item, index) => `${index + 1}. ${isCompletedToken(item) ? renderTokenRow(item, now) : renderUnboundedTokenRow(item, now)}`).join("\n\n")}`;
}

async function sendTimeList(ctx: Context, page: number, windowHours?: number, minVolume?: number): Promise<void> {
  const feed = ctx.from ? await getUserFeedConfig(ctx.from.id) : undefined;
  const source = selectedFeedSource();
  const diagnosticFeed = ctx.chat?.type === "private" ? feed : undefined;
  const pageSize = diagnosticFeed ? 2 : 10;
  const tokens = await listTokens("time", page, pageSize, windowHours, minVolume, source);
  const keyboard = new InlineKeyboard();
  const windowToken = windowHours ? String(windowHours) : "all";
  const volumeToken = minVolume ?? 0;
  if (page > 1) keyboard.text("Previous", `tokens:time:${windowToken}:${page - 1}:${volumeToken}`);
  if (await hasNextPage(page, pageSize, windowHours, minVolume, source)) keyboard.text("Continue", `tokens:time:${windowToken}:${page + 1}:${volumeToken}`);
  const volumeSuffix = minVolume ? ` (volume >= ${minVolume.toLocaleString("en-US")})` : "";
  const title = windowHours ? `📡 Latest ${displayChain(source)} tokens (last 24 hours)${volumeSuffix}, page ${page}` : `📚 All ${displayChain(source)} bonding-curve tokens, page ${page}`;
  await ctx.reply(render(tokens, title, diagnosticFeed), { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: keyboard });
}

async function sendUnboundedList(ctx: Context, page: number, minVolume?: number): Promise<void> {
  const feed = ctx.from ? await getUserFeedConfig(ctx.from.id) : undefined;
  const source = selectedFeedSource();
  const diagnosticFeed = ctx.chat?.type === "private" ? feed : undefined;
  const pageSize = diagnosticFeed ? 2 : 10;
  const tokens = await listUnboundedTokens(page, pageSize, minVolume, source);
  const keyboard = new InlineKeyboard();
  const volumeToken = minVolume ?? 0;
  if (page > 1) keyboard.text("Previous", `unbounded:${page - 1}:${volumeToken}`);
  if (await hasNextUnboundedPage(page, pageSize, minVolume, source)) keyboard.text("Continue", `unbounded:${page + 1}:${volumeToken}`);
  const volumeSuffix = minVolume ? ` (volume >= ${minVolume.toLocaleString("en-US")})` : "";
  const sourceDescription = source === "STONK" ? "launches" : "unbounded tokens (below 100%, DEX paid, organic)";
  const title = `🚀 ${displayChain(source)} ${sourceDescription}${volumeSuffix}, page ${page}`;
  await ctx.reply(renderUnbounded(tokens, title, diagnosticFeed), { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: keyboard });
}

async function sendOpenTradePositions(ctx: Context): Promise<void> {
  if (!ctx.from) throw new Error("Telegram user tidak tersedia");
  const positions = await listOpenTradePositions(ctx.from.id);
  if (!positions.length) {
    await ctx.reply("📈 Open Trade Positions\n\nYou have no open positions.", { reply_markup: menuKeyboard });
    return;
  }
  const keyboard = new InlineKeyboard();
  const fields = await Promise.all(positions.map(async (position, index) => {
    const isSolanaPosition = position.chain === "stonk" || position.chain === config.GMGN_CHAIN;
    let marketValue: Awaited<ReturnType<typeof getPositionMarketValue>> | undefined;
    try {
      marketValue = await getPositionMarketValue(position);
    } catch (error) {
      console.error(`Position quote failed | user=${position.telegramId} | position=${position.id}:`, error);
    }
    let costBasis: number | undefined = resolvePositionCostBasis(position.amountNative, position.amountSol);
    let realizedProceeds: number | undefined = (position.takeProfit1Sol ?? 0) + (position.takeProfit2Sol ?? 0);
    let costBasisVerified = !isSolanaPosition;
    if (isSolanaPosition && position.txHash && !position.txHash.startsWith("DRY_RUN:")) {
      try {
        const cashFlow = await getSolanaPositionCashFlow(position);
        costBasis = Number(cashFlow.entryCostLamports) / 1e9;
        realizedProceeds = Number(cashFlow.realizedProceedsLamports) / 1e9;
        costBasisVerified = true;
      } catch (error) {
        console.error(`Position cash-flow verification failed | user=${position.telegramId} | position=${position.id}:`, error);
        costBasis = undefined;
        realizedProceeds = undefined;
      }
    } else if (isSolanaPosition && !position.txHash) {
      costBasis = undefined;
      realizedProceeds = undefined;
    }
    const pnl = marketValue && costBasis !== undefined && realizedProceeds !== undefined
      ? calculatePositionPnl(marketValue.nativeValue, realizedProceeds, costBasis)
      : undefined;
    if (isSolanaPosition) keyboard.text(`Close #${index + 1} to SOL`, `position:close:${position.id}`).row();
    const rows = [
        ["Chain", displayChain(position.chain)],
      ["Trade ID", position.id],
      ["Transaction hash", position.txHash ?? "-"],
      [isSolanaPosition ? costBasisVerified ? "BUY wallet net debit" : "BUY amount (estimate)" : "Amount in", `${formatNativeAmount(costBasis)} ${position.nativeSymbol ?? "SOL"}`],
      ["Entry price/token (swap amount)", position.tokenPrice > 0 ? `${formatNativeAmount(position.tokenPrice)} ${position.nativeSymbol ?? "SOL"}` : "Unavailable"],
      ["Current price/token", marketValue ? `${formatNativeAmount(marketValue.currentPrice)} ${marketValue.nativeSymbol}` : "Unavailable"],
      ["Token", position.tokenSymbol ?? "-"],
      ["Amount token", formatVolume(position.tokenAmount)],
      ["Current value", marketValue ? `${formatNativeAmount(marketValue.nativeValue)} ${marketValue.nativeSymbol}` : "Unavailable"],
      ["Realized net cash flow", `${formatNativeAmount(realizedProceeds)} ${position.nativeSymbol ?? "SOL"}`],
      ["PnL (wallet-debit basis; before SELL costs)", pnl === undefined ? "Unavailable (cash flow unverified)" : `${formatNativeAmount(pnl.amount)} ${position.nativeSymbol ?? "SOL"} (${formatVolume(pnl.percent)}%)`],
      ["Status", position.status],
      ["Created", dateFormatter.format(position.createdAt)]
    ];
    const width = Math.max(...rows.map(([key]) => key.length));
    const addressUrl = tokenUrl(position.chain, position.tokenAddress, position.chain === "stonk" ? "stonkfun" : undefined);
    return `${index + 1}.\n<pre>${escapeHtml(rows.map(([key, value]) => `${key.padEnd(width)} : ${value}`).join("\n"))}</pre>\nToken address: <a href="${escapeHtml(addressUrl)}">${escapeHtml(position.tokenAddress)}</a>`;
  }));
  await ctx.reply(`Open Trade Positions\n\n${fields.join("\n\n")}`, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: keyboard });
}

const VOLUME_PROMPT = "Enter a minimum 24h volume to narrow the list (for example: 100000). Enter 0 to show all tokens, including those below your configured feed-volume filter.";
const walletKeyboard = new InlineKeyboard()
  .text("💰 Balance", "wallet:balance")
  .text("📥 Receive", "wallet:receive")
  .row()
  .text("📤 Send", "wallet:send")
  .row()
  .text("➕ Import wallet", "wallet:import:choose");
const feedConfigKeyboard = new InlineKeyboard()
  .text("⛓️ Chain", "feedcfg:chain")
  .row()
  .text("🔑 GMGN API key", "feedcfg:gmgn-key")
  .row()
  .text("✅ Completed filters", "feedcfg:group:completed")
  .text("🚀 Unbounded filters", "feedcfg:group:unbounded")
  .row()
  .text("🛡️ Anti-Rug", "feedcfg:group:antirug");
const traderConfigKeyboard = new InlineKeyboard()
  .text("SOL / position", "tradecfg:solAmountTradePerPosition")
  .text("ETH / position", "tradecfg:ethAmountTradePerPosition")
  .text("Max positions", "tradecfg:maxTradePositions")
  .row()
  .text("Take-profit %", "tradecfg:autoSellMcapIncreasePercent")
  .text("Max-loss %", "tradecfg:autoSellMcapDecreasePercent")
  .row()
  .text("Helius API key", "tradecfg:heliusApiKey")
  .row()
  .text("Auto ON/OFF", "tradecfg:statusAutoTradeBot")
  .text("Dry-run ON/OFF", "tradecfg:statusDryRun");

function formatTraderConfig(configValue: Awaited<ReturnType<typeof getTraderConfig>>): string {
  return `⚙️ Trade configuration\n\nSOL per position: ${configValue.solAmountTradePerPosition}\nETH per legacy EVM position: ${configValue.ethAmountTradePerPosition}\nMaximum positions per chain: ${configValue.maxTradePositions}\nTake-profit quote increase / minimum net profit: ${configValue.autoSellMcapIncreasePercent}%${configValue.autoSellMcapIncreasePercent > 0 ? " (Jupiter quote proxy; net target includes verified entry costs and estimated sell costs)" : " (disabled)"}\nMaximum-loss quote decrease: ${configValue.autoSellMcapDecreasePercent}%${configValue.autoSellMcapDecreasePercent > 0 ? " (independent from Take-profit; actual loss may exceed this due to polling, slippage, or execution failure)" : " (independent from Take-profit; disabled)"}\nAuto-trade: ${configValue.statusAutoTradeBot ? "ON" : "OFF"}\nDry-run: ${configValue.statusDryRun ? "ON" : "OFF"}`;
}

function formatFeedConfig(value: Awaited<ReturnType<typeof getUserFeedConfig>>): string {
  const apiKeyMode = value.gmgnApiKeyEncrypted ? "Your encrypted key" : config.GMGN_API_KEY ? "Shared default key" : "No key configured";
  const marketCapRange = (minimum: number, maximum: number): string =>
    `${minimum > 0 ? `>= $${formatVolume(minimum)} USD` : "no minimum"}, ${maximum > 0 ? `<= $${formatVolume(maximum)} USD` : "no maximum"}`;
  return `🧩 Feed configuration\n\nChain: SOLANA (all supported Solana launchpads)\nGMGN API key: ${apiKeyMode}\nCompleted (bonding curve): ${value.completedTypes}, bonding age <= ${value.completedMaxBondingAgeHours}h, token age since creation ${value.completedMinTokenAgeHours}-${value.completedMaxTokenAgeHours}h, X mentions ${value.completedMinXMentions}-${value.completedMaxXMentions}, market cap ${marketCapRange(value.completedMinMarketCap, value.completedMaxMarketCap)}, volume >= ${value.completedMinVolume24h}, holders >= ${value.completedMinHolderCount}\nUnbounded (unbonding curve): ${value.unboundedTypes}, token age since creation ${value.unboundedMinTokenAgeHours}-${value.unboundedMaxTokenAgeHours}h, bonding curve progress >= ${value.unboundedMinBondingCurveProgressPercent}%, volume >= ${value.unboundedMinVolume24h}, X mentions ${value.unboundedMinXMentions}-${value.unboundedMaxXMentions}, market cap ${marketCapRange(value.unboundedMinMarketCap, value.unboundedMaxMarketCap)}, holders >= ${value.unboundedMinHolderCount}\nAnti-Rug: ${value.antiRugEnabled ? `ON (Top 10 <= ${value.antiRugMaxTop10HolderPercent}%, LP locked >= ${value.antiRugMinLiquidityLockPercent}%)` : "OFF (inactive)"}`;
}

function feedFieldValue(value: Awaited<ReturnType<typeof getUserFeedConfig>>, field: FeedConfigField): string {
  return String(value[field]);
}

function feedFieldLabel(field: FeedConfigField): string {
  return feedConfigFieldLabels[field] ?? field;
}

function feedFieldExample(field: FeedConfigField): string {
  if (field === "antiRugMaxTop10HolderPercent") return "20";
  if (field === "antiRugMinLiquidityLockPercent") return "100";
  if (field.endsWith("Types")) return "completed";
  if (field.endsWith("Limit")) return "80";
  if (field.endsWith("MinTokenAgeHours")) return "0.5";
  if (field.endsWith("BondingCurveProgressPercent")) return "50";
  if (field.endsWith("MinHolderCount")) return "100";
  if (field.endsWith("MaxXMentions")) return "100";
  if (field.includes("Volume")) return "20000";
  if (field.includes("MarketCap")) return field.startsWith("completedMax") || field.startsWith("unboundedMax") ? "0" : "20000";
  if (field.includes("Mentions")) return "1";
  if (field.includes("BundlerRate") || field.includes("RugRatio")) return "0.2";
  if (field.includes("Age")) return field.includes("Minutes") ? "15" : "24";
  return "0";
}

function feedFieldHelp(field: FeedConfigField): string {
  if (field.startsWith("antiRug")) return "Enter a percentage from 0 to 100. Anti-Rug checks are inactive while the Anti-Rug master toggle is OFF.";
  if (field.endsWith("MinVolume24h")) return "Enter the minimum 24h trading volume in USD. Use 0 for no minimum.";
  if (field.endsWith("MinTokenAgeHours")) return "Enter the minimum age in hours, measured from token creation (not bonding-curve completion). Use 0 for no minimum; it must not exceed the maximum token age.";
  if (field.endsWith("MaxTokenAgeHours")) return "Enter the maximum age in hours, measured from token creation. It must not be lower than the minimum token age.";
  if (field.endsWith("MinMarketCap")) return "Enter the minimum market cap in USD. Use 0 for no minimum.";
  if (field.endsWith("MaxMarketCap")) return "Enter the maximum market cap in USD. Use 0 to disable the maximum; a positive limit requires GMGN to report market cap.";
  if (field.endsWith("BondingCurveProgressPercent")) return "Enter minimum bonding curve progress in percent (0-100). Use 0 for no minimum.";
  if (field.endsWith("MinHolderCount")) return "Enter a whole-number minimum holder count from GMGN. Use 0 for no minimum; tokens without a GMGN holder_count value will not pass.";
  if (field.endsWith("MinXMentions")) return "Enter a whole-number minimum X mention count. The minimum cannot exceed the configured maximum.";
  if (field.endsWith("MaxXMentions")) return "Enter a whole-number maximum X mention count. The maximum cannot be lower than the configured minimum.";
  return "";
}

async function replyFeedConfig(ctx: Context): Promise<void> {
  if (!ctx.from) throw new Error("Telegram user is unavailable");
  const value = await getUserFeedConfig(ctx.from.id);
  await ctx.reply(formatFeedConfig(value), { reply_markup: feedConfigKeyboard });
}

async function replyTraderConfig(ctx: Context): Promise<void> {
  if (!ctx.from) throw new Error("Telegram user is unavailable");
  const configValue = await getTraderConfig(ctx.from.id);
  await ctx.reply(formatTraderConfig(configValue), { reply_markup: traderConfigKeyboard });
}

function walletMenuText(walletAddress: string): string {
  return `👛 Multichain wallets\nLegacy SOL wallet: <code>${escapeHtml(walletAddress)}</code>\n\nPrivate keys are encrypted and never displayed.`;
}

async function ensureTelegramUser(ctx: Context) {
  if (!ctx.from) throw new Error("Telegram user tidak tersedia");
  const user = await getTelegramUser(ctx.from.id);
  if (!user) throw new Error("User wallet is not registered");
  return user;
}

async function replyWalletMenu(ctx: Context): Promise<void> {
  const user = await ensureTelegramUser(ctx);
  const wallets = await listWallets(Number(user.telegramId));
  const activeSolana = await getActiveWallet(Number(user.telegramId), "SOLANA");
  const activeRobinhood = await getActiveWallet(Number(user.telegramId), "ROBINHOOD");
  const walletLines = wallets.length ? wallets.map((wallet) => {
    const active = wallet.id === activeSolana?.id || wallet.id === activeRobinhood?.id;
    return `${active ? "✅" : "▫️"} ${wallet.label ?? "Wallet"} [${wallet.chain === "ROBINHOOD" ? "Legacy EVM" : wallet.chain}] <code>${escapeHtml(wallet.walletAddress)}</code>`;
  }).join("\n") : "No imported wallets yet.";
  const walletActions = new InlineKeyboard();
  for (const wallet of wallets) {
    const active = wallet.id === activeSolana?.id || wallet.id === activeRobinhood?.id;
    const chainLabel = wallet.chain === "ROBINHOOD" ? "Legacy EVM" : wallet.chain;
    walletActions.text(active ? `✅ ${chainLabel} active` : `Use ${chainLabel}`, `wallet:active:${wallet.id}`).row();
    walletActions.text(`💰 ${chainLabel} balance`, `wallet:balance:${wallet.id}`).row();
    walletActions.text(`📤 ${chainLabel} send`, `wallet:send:${wallet.id}`).row();
    if (active) walletActions.text(`🔐 Export ${chainLabel} private key`, `wallet:export:${wallet.id}`).row();
  }
  walletActions.text("➕ Import wallet", "wallet:import:choose");
  await ctx.reply(`${walletMenuText(user.walletAddress)}\n\n✅ = wallet aktif untuk chain tersebut.\n\nWallets:\n${walletLines}`, { parse_mode: "HTML", reply_markup: walletActions });
}

const menuText = "🚦 Memecoin monitor is online. Choose an action:";
async function replyScreeningStatus(ctx: Context): Promise<void> {
  const progress = latestScreeningProgress;
  const report = latestScreeningReport;
  if (!progress && !report) {
    await ctx.reply(latestScreeningStatus, { reply_markup: menuKeyboard });
    return;
  }
  if (!ctx.from) {
    await ctx.reply("Tidak dapat mengidentifikasi user Telegram untuk membaca hasil filter personal.");
    return;
  }
  const chatId = ctx.chat?.id;
  if (chatId === undefined) {
    console.error(`Could not load screening status for user ${ctx.from.id}: Telegram chat context is missing`);
    return;
  }
  try {
    const feed = await getUserFeedConfig(ctx.from.id);
    const currentProgress = latestScreeningProgress;
    const currentReport = latestScreeningReport;
    if (currentProgress) {
      const text = formatScreeningProgressMessage(currentProgress, feed, ctx.from.id);
      const key = `${chatId}:${ctx.from.id}`;
      const existing = screeningStatusWatchers.get(key);
      if (existing) {
        try {
          await bot.api.editMessageText(existing.chatId, existing.messageId, text);
          existing.feed = feed;
          existing.lastText = text;
          return;
        } catch (error) {
          console.error(`Could not refresh screening status message for user ${ctx.from.id}:`, error);
          const errorCode = telegramErrorCode(error);
          if (errorCode === undefined || errorCode === 429 || errorCode >= 500) {
            await ctx.reply(text);
            return;
          }
          screeningStatusWatchers.delete(key);
        }
      }
      // Keep live status messages editable; do not attach the reply keyboard here.
      const message = await ctx.reply(text);
      screeningStatusWatchers.set(key, {
        key,
        userId: ctx.from.id,
        chatId,
        messageId: message.message_id,
        feed,
        lastText: text
      });
      scheduleScreeningStatusRefresh();
      return;
    }
    if (!currentReport) {
      await ctx.reply(latestScreeningStatus, { reply_markup: menuKeyboard });
      return;
    }
    const messages = formatScreeningStatus(currentReport, feed, ctx.from.id);
    for (let index = 0; index < messages.length; index++) {
      await ctx.reply(messages[index], index === 0 ? { reply_markup: menuKeyboard } : {});
    }
  } catch (error) {
    console.error(`Could not load screening status for user ${ctx.from.id}:`, error);
    await ctx.reply("Hasil screening tidak dapat dimuat saat ini. Silakan coba lagi.");
  }
}

bot.command("start", (ctx) => ctx.reply(menuText, { reply_markup: menuKeyboard }));
bot.command("menu", (ctx) => ctx.reply(menuText, { reply_markup: menuKeyboard }));
bot.command("status", (ctx) => replyScreeningStatus(ctx));
bot.command("latest", (ctx) => {
  pendingVolumeInput.set(ctx.chat.id, "latest");
  return ctx.reply(VOLUME_PROMPT);
});
bot.command("all", (ctx) => sendTimeList(ctx, 1));
bot.command("unbounded", (ctx) => {
  pendingVolumeInput.set(ctx.chat.id, "unbounded");
  return ctx.reply(VOLUME_PROMPT);
});
bot.command("topmentions", async (ctx) => {
  const feed = ctx.from ? await getUserFeedConfig(ctx.from.id) : undefined;
  const items = await listTopMentions(10, selectedFeedSource());
  await ctx.reply(renderTopMentions(items, `🔥 ${feed ? displayChain(feed.chain) : "SOLANA"} top X mentions`), { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
});
bot.command("wallet", (ctx) => replyWalletMenu(ctx));
bot.command("wallets", (ctx) => replyWalletMenu(ctx));
bot.command("configtrade", (ctx) => replyTraderConfig(ctx));
bot.command("configsystem", (ctx) => replyFeedConfig(ctx));
bot.command("cancel", async (ctx) => {
  if (ctx.from) {
    pendingFeedConfig.delete(ctx.from.id);
    pendingGmgnApiKey.delete(ctx.from.id);
    pendingWalletImport.delete(ctx.from.id);
    pendingWalletSendSelection.delete(ctx.from.id);
  }
  await ctx.reply("Cancelled. No changes were made.", { reply_markup: menuKeyboard });
});
bot.command("tradepositions", (ctx) => sendOpenTradePositions(ctx));
bot.command("buy", async (ctx) => {
  if (!ctx.from) throw new Error("Telegram user tidak tersedia");
  const tokenAddress = ctx.match.trim();
  if (!tokenAddress) {
    await ctx.reply("Usage: /buy contract-address", { reply_markup: menuKeyboard });
    return;
  }
  try {
    const result = await manualBuyForUser(tokenAddress, ctx.from.id);
    const mode = result.dryRun ? "DRY-RUN" : "BUY";
    const reference = result.signature ?? result.requestId ?? "no signature";
    await ctx.reply(`Manual ${mode} succeeded\nToken: <code>${escapeHtml(tokenAddress)}</code>\nReference: <code>${escapeHtml(reference)}</code>`, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: menuKeyboard });
  } catch (error) {
    await ctx.reply(`Manual BUY failed: ${escapeHtml(formatUserTradeError("BUY", error))}`, { parse_mode: "HTML", reply_markup: menuKeyboard });
  }
});
bot.command("sell", async (ctx) => {
  if (!ctx.from) throw new Error("Telegram user tidak tersedia");
  const tokenAddress = ctx.match.trim();
  if (!tokenAddress) {
    await ctx.reply("Usage: /sell contract-address", { reply_markup: menuKeyboard });
    return;
  }
  try {
    const result = await manualSellForUser(tokenAddress, ctx.from.id);
    const mode = result.dryRun ? "DRY-RUN" : "SELL";
    const reference = result.signature ?? result.requestId ?? "no signature";
    const positionStatus = result.dryRun ? "Trade position was not changed because dry-run is enabled." : "Related trade positions were marked CLOSED.";
    await ctx.reply(`Manual ${mode} succeeded\nToken: <code>${escapeHtml(tokenAddress)}</code>\nReference: <code>${escapeHtml(reference)}</code>\n${positionStatus}`, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: menuKeyboard });
  } catch (error) {
    await ctx.reply(`Manual SELL failed: ${escapeHtml(formatUserTradeError("SELL", error))}`, { parse_mode: "HTML", reply_markup: menuKeyboard });
  }
});
bot.callbackQuery(/^position:close:confirm:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  try {
    const result = await manualClosePosition(ctx.match[1], ctx.from.id);
    const mode = result.dryRun ? "DRY-RUN quote only; no tokens were sold and the position remains OPEN." : "Position closed.";
    const reference = result.signature ?? result.requestId ?? "no signature";
    await ctx.reply(`Close position result\nProceeds: ${formatNativeAmount(result.proceeds)} ${result.nativeSymbol}\nReference: <code>${escapeHtml(reference)}</code>\n${mode}`, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: menuKeyboard });
    await sendOpenTradePositions(ctx);
  } catch (error) {
    await ctx.reply(`Could not close position: ${escapeHtml(formatUserTradeError("SELL", error))}`, { parse_mode: "HTML", reply_markup: menuKeyboard });
  }
});
bot.callbackQuery(/^position:close:(?!confirm:|cancel$)(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  try {
    const preview = await getManualClosePreview(ctx.match[1], ctx.from.id);
    const proceeds = preview.estimatedProceeds === undefined
      ? `Unavailable${preview.quoteError ? ` (${escapeHtml(preview.quoteError)})` : ""}`
      : `${formatNativeAmount(preview.estimatedProceeds)} ${preview.nativeSymbol}`;
    const pnl = preview.estimatedPnl === undefined
      ? "Unavailable"
      : `${formatNativeAmount(preview.estimatedPnl)} ${preview.nativeSymbol} (${formatVolume(preview.pnlPercent)}%)`;
    const basis = preview.basisVerified ? "verified wallet cash flow" : "recorded position cost (unverified)";
    await ctx.reply(`Manual SELL preview\nEstimated proceeds: ${proceeds}\nEstimated PnL after sell: ${pnl}\nBasis: ${basis}\n\nThis is an estimate, not a profit guarantee. Confirming will swap the full position to SOL even if the quote indicates a loss.`, {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard()
        .text("Confirm SELL", `position:close:confirm:${ctx.match[1]}`)
        .text("Cancel", "position:close:cancel")
    });
  } catch (error) {
    await ctx.reply(`Could not prepare manual SELL preview: ${escapeHtml(formatUserTradeError("SELL", error))}`, { parse_mode: "HTML", reply_markup: menuKeyboard });
  }
});
bot.callbackQuery("position:close:cancel", async (ctx) => {
  await ctx.answerCallbackQuery("Cancelled; no swap was sent.");
});
bot.on("message:text", async (ctx, next) => {
  if (ctx.from && pendingGmgnApiKey.has(ctx.from.id)) {
    pendingGmgnApiKey.delete(ctx.from.id);
    if (ctx.chat.type !== "private") {
      await ctx.reply("For your security, configure the GMGN API key only in a private chat with this bot.");
      return;
    }
    const apiKey = ctx.message.text.trim();
    if (!apiKey) {
      await ctx.reply("GMGN API key cannot be empty. No key was saved.");
      return;
    }
    try {
      await updateUserFeedConfig(ctx.from.id, { gmgnApiKeyEncrypted: encryptGmgnApiKey(apiKey) });
      let deleted = true;
      try {
        await ctx.deleteMessage();
      } catch {
        deleted = false;
      }
      await ctx.reply(`GMGN API key saved encrypted. ${deleted ? "Your key message was deleted." : "Please delete the message containing your key from this chat."}`, { reply_markup: feedConfigKeyboard });
    } catch {
      try {
        await ctx.deleteMessage();
      } catch {
        console.warn("Could not delete a GMGN API key message after a storage failure");
      }
      console.error("Could not save the user's GMGN API key");
      await ctx.reply("Could not save the GMGN API key. The key was not logged; please try again.", { reply_markup: feedConfigKeyboard });
    }
    return;
  }
  if (ctx.from && pendingWalletImport.has(ctx.from.id)) {
    const chain = pendingWalletImport.get(ctx.from.id)!;
    pendingWalletImport.delete(ctx.from.id);
    try {
      const wallet = importWalletForChain(chain, ctx.message.text);
      await addWallet(ctx.from.id, chain, wallet.address, wallet.encryptedPrivateKey);
      await ctx.reply(`Wallet imported successfully.\nChain: ${chain}\nAddress: <code>${escapeHtml(wallet.address)}</code>`, { parse_mode: "HTML", reply_markup: walletKeyboard });
    } catch (error) {
      await ctx.reply(`Wallet import failed: ${error instanceof Error ? error.message : "unknown error"}`, { reply_markup: walletKeyboard });
    }
    return;
  }
  if (ctx.from && pendingWalletSendSelection.has(ctx.from.id)) {
    const parts = ctx.message.text.trim().split(/\s+/);
    if (parts.length !== 2) {
      await ctx.reply("Invalid format. Send: wallet_address amount_SOL");
      return;
    }
    const walletId = pendingWalletSendSelection.get(ctx.from.id)!;
    pendingWalletSendSelection.delete(ctx.from.id);
    try {
      const wallet = await getWallet(ctx.from.id, walletId);
      if (!wallet || wallet.chain !== "SOLANA") throw new Error("Selected wallet is not available for Solana transfers");
      const signature = await sendSol(wallet.encryptedPrivateKey, parts[0], Number(parts[1]));
      await ctx.reply(`Transaction sent successfully.\nSignature: <code>${escapeHtml(signature)}</code>`, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: walletKeyboard });
    } catch (error) {
      await ctx.reply(`Transaction failed: ${error instanceof Error ? error.message : "unknown error"}`, { reply_markup: walletKeyboard });
    }
    return;
  }
  if (ctx.from && pendingFeedConfig.has(ctx.from.id)) {
    const field = pendingFeedConfig.get(ctx.from.id)!;
    const value = ctx.message.text.trim();
    try {
      const textFields: FeedConfigField[] = ["completedTypes", "unboundedTypes"];
      const numericValue = Number(value.replace(",", "."));
      const update = textFields.includes(field) ? { [field]: value } : { [field]: numericValue };
      if (!textFields.includes(field) && (!Number.isFinite(numericValue) || numericValue < 0)) throw new Error("Value must be a number greater than or equal to 0");
      const current = await getUserFeedConfig(ctx.from.id);
      if (field.endsWith("MinHolderCount") && (!/^\d+$/.test(value) || !Number.isSafeInteger(numericValue) || numericValue > 2_147_483_647)) throw new Error("Minimum holder count must be a whole number from 0 to 2147483647");
      if (field.endsWith("XMentions") && (!/^\d+$/.test(value) || !Number.isSafeInteger(numericValue) || numericValue > 2_147_483_647)) throw new Error("X mention limits must be whole numbers from 0 to 2147483647");
      if ((field === "unboundedMinBondingCurveProgressPercent" || field.startsWith("antiRug")) && numericValue > 100) throw new Error("Percentage values must not exceed 100%");
      if (field === "completedMinTokenAgeHours" && numericValue > current.completedMaxTokenAgeHours) throw new Error("Minimum token age cannot exceed maximum token age");
      if (field === "completedMaxTokenAgeHours" && numericValue < current.completedMinTokenAgeHours) throw new Error("Maximum token age cannot be lower than minimum token age");
      if (field === "unboundedMinTokenAgeHours" && numericValue > current.unboundedMaxTokenAgeHours) throw new Error("Minimum token age cannot exceed maximum token age");
      if (field === "unboundedMaxTokenAgeHours" && numericValue < current.unboundedMinTokenAgeHours) throw new Error("Maximum token age cannot be lower than minimum token age");
      if (field === "completedMinXMentions" && numericValue > current.completedMaxXMentions) throw new Error("Minimum X mentions cannot exceed the maximum");
      if (field === "completedMaxXMentions" && numericValue < current.completedMinXMentions) throw new Error("Maximum X mentions cannot be lower than the minimum");
      if (field === "unboundedMinXMentions" && numericValue > current.unboundedMaxXMentions) throw new Error("Minimum X mentions cannot exceed the maximum");
      if (field === "unboundedMaxXMentions" && numericValue < current.unboundedMinXMentions) throw new Error("Maximum X mentions cannot be lower than the minimum");
      if (field === "completedMinMarketCap" && current.completedMaxMarketCap > 0 && numericValue > current.completedMaxMarketCap) throw new Error("Minimum market cap cannot exceed the maximum");
      if (field === "completedMaxMarketCap" && numericValue > 0 && numericValue < current.completedMinMarketCap) throw new Error("Maximum market cap cannot be lower than the minimum");
      if (field === "unboundedMinMarketCap" && current.unboundedMaxMarketCap > 0 && numericValue > current.unboundedMaxMarketCap) throw new Error("Minimum market cap cannot exceed the maximum");
      if (field === "unboundedMaxMarketCap" && numericValue > 0 && numericValue < current.unboundedMinMarketCap) throw new Error("Maximum market cap cannot be lower than the minimum");
      await updateUserFeedConfig(ctx.from.id, update);
      pendingFeedConfig.delete(ctx.from.id);
      await replyFeedConfig(ctx);
    } catch (error) {
      await ctx.reply(`Feed configuration failed: ${error instanceof Error ? error.message : "unknown error"}`, { reply_markup: feedConfigKeyboard });
    }
    return;
  }
  if (ctx.from && pendingTraderConfig.has(ctx.from.id)) {
    const field = pendingTraderConfig.get(ctx.from.id)!;
    const value = ctx.message.text.trim();
    try {
      if (field === "heliusApiKey") {
        if (!value) throw new Error("API key cannot be empty");
        await updateTraderConfig(ctx.from.id, { heliusApiKey: value, heliusRpcUrl: `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(value)}` });
      } else {
        const numericValue = Number(value.replace(",", "."));
        if (!Number.isFinite(numericValue) || numericValue < 0) throw new Error("Value must be a number >= 0");
        if (field === "maxTradePositions" && (!Number.isInteger(numericValue) || numericValue < 1)) throw new Error("Maximum positions must be an integer >= 1");
        if (field === "autoSellMcapDecreasePercent" && numericValue >= 100) throw new Error("Maximum loss must be 0 (disabled) or a percentage below 100");
        await updateTraderConfig(ctx.from.id, { [field]: numericValue });
      }
      pendingTraderConfig.delete(ctx.from.id);
      await replyTraderConfig(ctx);
    } catch (error) {
      await ctx.reply(`Configuration failed: ${error instanceof Error ? error.message : "unknown error"}`, { reply_markup: traderConfigKeyboard });
    }
    return;
  }
  const pending = pendingVolumeInput.get(ctx.chat.id);
  if (!pending) return next();
  const normalized = ctx.message.text.trim().replace(/[.,\s]/g, "");
  if (!/^\d+$/.test(normalized)) return next();
  pendingVolumeInput.delete(ctx.chat.id);
  const minVolume = Number(normalized) || undefined;
  if (pending === "latest") {
    await sendTimeList(ctx, 1, 24, minVolume);
  } else {
    await sendUnboundedList(ctx, 1, minVolume);
  }
});
bot.callbackQuery(/^tokens:time:(24|all):(\d+):(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const minVolume = Number(ctx.match[3]) || undefined;
  await sendTimeList(ctx, Number(ctx.match[2]), ctx.match[1] === "24" ? 24 : undefined, minVolume);
});
bot.callbackQuery(/^unbounded:(\d+):(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const minVolume = Number(ctx.match[2]) || undefined;
  await sendUnboundedList(ctx, Number(ctx.match[1]), minVolume);
});

bot.hears("📡 Latest Tokens", (ctx) => {
  pendingVolumeInput.set(ctx.chat.id, "latest");
  return ctx.reply(VOLUME_PROMPT);
});
bot.hears("📚 All Tokens", (ctx) => sendTimeList(ctx, 1));
bot.hears("🔥 Top X Mentions", async (ctx) => {
  const feed = ctx.from ? await getUserFeedConfig(ctx.from.id) : undefined;
  const items = await listTopMentions(10, selectedFeedSource());
  await ctx.reply(renderTopMentions(items, `🔥 ${feed ? displayChain(feed.chain) : "SOLANA"} top X mentions`), { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: menuKeyboard });
});
bot.hears("🚀 Unbounded Feed", (ctx) => {
  pendingVolumeInput.set(ctx.chat.id, "unbounded");
  return ctx.reply(VOLUME_PROMPT);
});
bot.hears("📊 Screening Status", (ctx) => replyScreeningStatus(ctx));
bot.hears("👛 Wallets", (ctx) => replyWalletMenu(ctx));
bot.hears("⚙️ Trade Config", (ctx) => replyTraderConfig(ctx));
bot.hears("🧩 Feed Config", (ctx) => replyFeedConfig(ctx));
bot.hears("📈 Open Positions", (ctx) => sendOpenTradePositions(ctx));
for (const field of ["solAmountTradePerPosition", "ethAmountTradePerPosition", "maxTradePositions", "autoSellMcapIncreasePercent", "autoSellMcapDecreasePercent", "heliusApiKey"] as const) {
  bot.callbackQuery(`tradecfg:${field}`, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.from) return;
    pendingTraderConfig.set(ctx.from.id, field);
    await ctx.reply(field === "heliusApiKey"
      ? "Kirim API key Helius:"
      : field === "autoSellMcapIncreasePercent"
        ? "Masukkan persentase kenaikan quote Jupiter sebagai pemicu take-profit dan target minimum profit bersih (misalnya 1). Penjualan hanya dikirim jika batas output setelah fee dan estimasi biaya transaksi memenuhi target tersebut. Ini proxy MCAP, bukan MCAP USD langsung. Nilai 0 menonaktifkan fitur."
        : field === "autoSellMcapDecreasePercent"
          ? "Masukkan penurunan quote Jupiter dari harga entry untuk memicu cut-loss (misalnya 10). Nilai ini terpisah dari Take-profit dan tidak mengikutinya otomatis. Nilai 0 menonaktifkan fitur; nilai aktif harus di bawah 100. Pemantauan tiap 2 detik, tetapi slippage, perubahan harga, atau kegagalan eksekusi dapat membuat kerugian aktual lebih besar."
        : `Kirim nilai untuk ${field}:`, { reply_markup: traderConfigKeyboard });
  });
}
bot.callbackQuery("tradecfg:statusAutoTradeBot", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const current = await getTraderConfig(ctx.from.id);
  await updateTraderConfig(ctx.from.id, { statusAutoTradeBot: !current.statusAutoTradeBot });
  await replyTraderConfig(ctx);
});
bot.callbackQuery("tradecfg:statusDryRun", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const current = await getTraderConfig(ctx.from.id);
  await updateTraderConfig(ctx.from.id, { statusDryRun: !current.statusDryRun });
  await replyTraderConfig(ctx);
});
bot.callbackQuery(/^wallet:balance:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  try {
    if (!ctx.from) throw new Error("Telegram user is unavailable");
    const wallet = await getWallet(ctx.from.id, ctx.match[1]);
    if (!wallet) throw new Error("Wallet not found for this Telegram user");
    if (wallet.chain === "SOLANA") {
      const balance = await getSolBalance(wallet.walletAddress);
      await ctx.reply(`Balance [${wallet.chain}]: <code>${balance.toFixed(9)} SOL</code>`, { parse_mode: "HTML", reply_markup: walletKeyboard });
    } else if (wallet.chain === "ROBINHOOD") {
      const balance = await getRobinhoodBalance(wallet.walletAddress);
      await ctx.reply(`Balance [Legacy EVM]: <code>${balance.toFixed(9)} ${escapeHtml(config.ROBINHOOD_NATIVE_SYMBOL)}</code>`, { parse_mode: "HTML", reply_markup: walletKeyboard });
    } else {
      throw new Error(`Balance lookup is not available for ${wallet.chain}`);
    }
  } catch (error) {
    await ctx.reply(`Could not read balance: ${error instanceof Error ? error.message : "unknown error"}`, { reply_markup: walletKeyboard });
  }
});
bot.callbackQuery(/^wallet:active:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  try {
    if (!ctx.from) throw new Error("Telegram user is unavailable");
    await setActiveWallet(ctx.from.id, ctx.match[1]);
    await ctx.reply("Wallet aktif berhasil diperbarui.", { reply_markup: walletKeyboard });
    await replyWalletMenu(ctx);
  } catch (error) {
    await ctx.reply(`Could not set active wallet: ${error instanceof Error ? error.message : "unknown error"}`, { reply_markup: walletKeyboard });
  }
});
bot.callbackQuery(/^wallet:export:(?!confirm:)(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  if (ctx.chat?.type !== "private") {
    await ctx.reply("Export private key hanya tersedia di private chat Telegram demi keamanan.", { reply_markup: walletKeyboard });
    return;
  }
  const wallet = await getWallet(ctx.from.id, ctx.match[1]);
  if (!wallet) {
    await ctx.reply("Wallet not found for this Telegram user.", { reply_markup: walletKeyboard });
    return;
  }
  const active = await getActiveWallet(ctx.from.id, wallet.chain as "SOLANA" | "ROBINHOOD");
  if (!active || active.id !== wallet.id) {
    await ctx.reply("Wallet ini bukan wallet aktif. Buka /wallets lalu pilih wallet aktif terlebih dahulu.", { reply_markup: walletKeyboard });
    return;
  }
  await ctx.reply("PERINGATAN: private key akan dikirim ke chat ini. Pastikan chat privat dan hapus pesan setelah disimpan. Tekan konfirmasi hanya jika benar-benar yakin.", {
    reply_markup: new InlineKeyboard().text("⚠️ Konfirmasi export private key", `wallet:export:confirm:${wallet.id}`).row().text("Batal", "wallet:cancel")
  });
});
bot.callbackQuery(/^wallet:export:confirm:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  try {
    if (!ctx.from) throw new Error("Telegram user is unavailable");
    if (ctx.chat?.type !== "private") throw new Error("Export private key hanya tersedia di private chat Telegram");
    const wallet = await getWallet(ctx.from.id, ctx.match[1]);
    if (!wallet) throw new Error("Wallet not found for this Telegram user");
    const active = await getActiveWallet(ctx.from.id, wallet.chain as "SOLANA" | "ROBINHOOD");
    if (!active || active.id !== wallet.id) throw new Error("Wallet is no longer active");
    const privateKey = exportPrivateKey(wallet.encryptedPrivateKey, wallet.chain as "SOLANA" | "ROBINHOOD");
    await ctx.reply(`Private key ${wallet.chain} untuk address <code>${escapeHtml(wallet.walletAddress)}</code>:\n\n<pre>${escapeHtml(privateKey)}</pre>\n\nHapus pesan ini setelah private key diamankan.`, { parse_mode: "HTML", reply_markup: walletKeyboard });
  } catch (error) {
    await ctx.reply(`Private key export failed: ${error instanceof Error ? error.message : "unknown error"}`, { reply_markup: walletKeyboard });
  }
});
bot.callbackQuery("wallet:balance", async (ctx) => {
  await ctx.answerCallbackQuery();
  await replyWalletMenu(ctx);
});
bot.callbackQuery("wallet:receive", async (ctx) => {
  await ctx.answerCallbackQuery();
  await replyWalletMenu(ctx);
});
bot.callbackQuery(/^wallet:send:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const wallet = await getWallet(ctx.from.id, ctx.match[1]);
  if (!wallet) {
    await ctx.reply("Wallet not found for this Telegram user.", { reply_markup: walletKeyboard });
    return;
  }
  if (wallet.chain !== "SOLANA") {
    await ctx.reply(`Sending is not available for ${wallet.chain} until its official transaction adapter is configured.`, { reply_markup: walletKeyboard });
    return;
  }
  pendingWalletSendSelection.set(ctx.from.id, wallet.id);
  await ctx.reply("Send one message in this format: recipient_address amount_SOL\nExample: 9x... 0.01", { reply_markup: walletKeyboard });
});
bot.callbackQuery("wallet:send", async (ctx) => {
  await ctx.answerCallbackQuery();
  await replyWalletMenu(ctx);
});
bot.callbackQuery("wallet:import:choose", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const keyboard = new InlineKeyboard()
    .text("◎ Import Solana wallet", "wallet:import:SOLANA")
    .row()
    .text("🔗 Import legacy EVM wallet", "wallet:import:ROBINHOOD")
    .row()
    .text("Cancel", "wallet:cancel");
  await ctx.reply("Choose the wallet chain before entering credentials:", { reply_markup: keyboard });
});
bot.callbackQuery(/^wallet:import:(SOLANA|ROBINHOOD)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const chain = ctx.match[1] as "SOLANA" | "ROBINHOOD";
  pendingWalletImport.set(ctx.from.id, chain);
  const prompt = chain === "SOLANA"
    ? "Send a Solana private key as base58, a JSON byte array, or hex. It will be encrypted immediately. Never share it anywhere else."
    : "Send legacy EVM wallet credentials in one line: wallet_address private_key. The key will be encrypted immediately.";
  await ctx.reply(prompt, { reply_markup: walletKeyboard });
});
bot.callbackQuery("wallet:cancel", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.from) {
    pendingWalletImport.delete(ctx.from.id);
    pendingWalletSendSelection.delete(ctx.from.id);
  }
  await replyWalletMenu(ctx);
});
bot.callbackQuery("feedcfg:chain", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const current = await getUserFeedConfig(ctx.from.id);
  const keyboard = new InlineKeyboard()
    .text("✏️ Update", "feedcfg:chain:edit")
    .text("✖ Cancel", "feedcfg:cancel");
  await ctx.reply(`⛓️ Feed chain\n\nCurrent value: <code>SOLANA</code>\nFeed includes supported launchpads on Solana. Feed filters remain user-specific.\n\nChoose Update to confirm the chain, or Cancel to keep the current value.`, { parse_mode: "HTML", reply_markup: keyboard });
});
bot.callbackQuery("feedcfg:gmgn-key", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  if (ctx.chat?.type !== "private") {
    await ctx.reply("Open a private chat with this bot to configure your GMGN API key.");
    return;
  }
  const current = await getUserFeedConfig(ctx.from.id);
  const keyMode = current.gmgnApiKeyEncrypted ? "your encrypted key" : config.GMGN_API_KEY ? "shared default key" : "no key configured";
  const keyboard = new InlineKeyboard()
    .text("Set / replace key", "feedcfg:gmgn-key:set")
    .text("Remove key", "feedcfg:gmgn-key:remove")
    .row()
    .text("Cancel", "feedcfg:cancel");
  await ctx.reply(`GMGN API key\n\nCurrent setting: ${keyMode}\n\nCustom keys are encrypted before storage and are never displayed. Key requests use the credential's own rate-limit queue.`, { reply_markup: keyboard });
});
bot.callbackQuery("feedcfg:gmgn-key:set", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  if (ctx.chat?.type !== "private") {
    await ctx.reply("Open a private chat with this bot to configure your GMGN API key.");
    return;
  }
  pendingGmgnApiKey.add(ctx.from.id);
  await ctx.reply("Send your GMGN API key in this private chat. The key will be encrypted before storage, and the message will be deleted when possible. Send /cancel to stop.");
});
bot.callbackQuery("feedcfg:gmgn-key:remove", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  if (ctx.chat?.type !== "private") {
    await ctx.reply("Open a private chat with this bot to manage your GMGN API key.");
    return;
  }
  await updateUserFeedConfig(ctx.from.id, { gmgnApiKeyEncrypted: null });
  await replyFeedConfig(ctx);
});
bot.callbackQuery("feedcfg:chain:edit", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const keyboard = new InlineKeyboard();
  for (const chain of FEED_CHAINS) keyboard.text("◎ Solana — all launchpads", `feedcfg:setchain:${chain}`).row();
  keyboard.text("✖ Cancel", "feedcfg:cancel");
  await ctx.reply("Choose the blockchain for your feed. Launchpads are not separate chains; all supported Solana launchpads use your Completed and Unbounded filters.", { reply_markup: keyboard });
});
bot.callbackQuery(/^feedcfg:setchain:(SOLANA|STONK)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  await updateUserFeedConfig(ctx.from.id, { chain: "SOLANA" });
  await replyFeedConfig(ctx);
});
bot.callbackQuery("feedcfg:group:antirug", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const feed = await getUserFeedConfig(ctx.from.id);
  const keyboard = new InlineKeyboard()
    .text(`Anti-Rug ${feed.antiRugEnabled ? "ON" : "OFF"} — toggle`, "feedcfg:anti-rug:toggle")
    .row()
    .text(feedFieldLabel("antiRugMaxTop10HolderPercent"), "feedcfg:field:antiRugMaxTop10HolderPercent")
    .row()
    .text(feedFieldLabel("antiRugMinLiquidityLockPercent"), "feedcfg:field:antiRugMinLiquidityLockPercent")
    .row();
  if (feed.rugCheckApiKeyEncrypted) {
    keyboard.text("Remove unused saved API key", "feedcfg:anti-rug:key:remove").row();
  }
  keyboard.text("Back to Feed Config", "feedcfg:cancel");
  await ctx.reply(
    `🛡️ Anti-Rug for Completed and Unbounded\n\nStatus: ${feed.antiRugEnabled ? "ON" : "OFF"}\nMaximum Top 10 holder concentration: ${feed.antiRugMaxTop10HolderPercent}%\nMinimum LP lock: ${feed.antiRugMinLiquidityLockPercent}%\n\nData source: RugCheck public API; no API key is sent. The documented free limit is one request per second, and reports may be cached by the provider. Checks run only when an automatic BUY is about to be attempted. When enabled, mint and freeze authorities must be disabled, Top 10 holders must meet the configured limit, every reported market must meet the LP-lock limit, RugCheck must report zero active insiders, and score_normalised must be below 21 (Good range). A risky or incomplete result blocks the BUY; the feed notification still appears and a separate Telegram message shows the measured values, provider flags, source, and check time. LP burned is not accepted as proof; only documented lpLockedPct is checked.${feed.rugCheckApiKeyEncrypted ? "\n\nA previously saved API key is ignored and never sent. Remove it with the button below." : ""}`,
    { reply_markup: keyboard }
  );
});
bot.callbackQuery("feedcfg:anti-rug:toggle", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const current = await getUserFeedConfig(ctx.from.id);
  await updateUserFeedConfig(ctx.from.id, { antiRugEnabled: !current.antiRugEnabled });
  const feed = await getUserFeedConfig(ctx.from.id);
  const keyboard = new InlineKeyboard()
    .text(`Anti-Rug ${feed.antiRugEnabled ? "ON" : "OFF"} — toggle`, "feedcfg:anti-rug:toggle")
    .row()
    .text(feedFieldLabel("antiRugMaxTop10HolderPercent"), "feedcfg:field:antiRugMaxTop10HolderPercent")
    .row()
    .text(feedFieldLabel("antiRugMinLiquidityLockPercent"), "feedcfg:field:antiRugMinLiquidityLockPercent")
    .row();
  if (feed.rugCheckApiKeyEncrypted) {
    keyboard.text("Remove unused saved API key", "feedcfg:anti-rug:key:remove").row();
  }
  keyboard.text("Back to Feed Config", "feedcfg:cancel");
  await ctx.reply(`Anti-Rug is now ${feed.antiRugEnabled ? "ON" : "OFF"}.\nSource: RugCheck public API (no API key sent; documented free limit is one request per second).\n\n${feed.antiRugEnabled ? "Checks apply to Completed and Unbounded only when an automatic BUY is attempted. Unavailable or incomplete report data leaves the feed visible but blocks auto-buy." : "All Anti-Rug checks are inactive."}${feed.rugCheckApiKeyEncrypted ? "\nA previously saved API key is ignored and can be removed below." : ""}`, { reply_markup: keyboard });
});
bot.callbackQuery(/^feedcfg:anti-rug:key(?::set)?$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const feed = await getUserFeedConfig(ctx.from.id);
  const keyboard = new InlineKeyboard();
  if (feed.rugCheckApiKeyEncrypted) {
    keyboard.text("Remove saved key", "feedcfg:anti-rug:key:remove").row();
  }
  keyboard.text("Back", "feedcfg:group:antirug");
  await ctx.reply(
    `RugCheck API key\n\nA key is no longer required. Anti-Rug uses the public RugCheck report endpoint without sending any API key.${feed.rugCheckApiKeyEncrypted ? "\nA previously saved key is ignored." : ""}`,
    { reply_markup: keyboard }
  );
});
bot.callbackQuery("feedcfg:anti-rug:key:remove", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  await updateUserFeedConfig(ctx.from.id, { rugCheckApiKeyEncrypted: null });
  await ctx.reply("The saved legacy API key was removed. Anti-Rug uses the public RugCheck API and does not require a key.", { reply_markup: feedConfigKeyboard });
});
bot.callbackQuery(/^feedcfg:group:(completed|unbounded)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const group = ctx.match[1];
  const keyboard = new InlineKeyboard();
  const fields = feedConfigFields.filter((field) => field.toLowerCase().startsWith(group));
  for (const field of fields) keyboard.text(feedFieldLabel(field), `feedcfg:field:${field}`).row();
  await ctx.reply(`Choose a ${group} filter to edit:`, { reply_markup: keyboard });
});
bot.callbackQuery(/^feedcfg:field:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const field = ctx.match[1] as FeedConfigField;
  if (!feedConfigFields.includes(field)) return;
  const current = await getUserFeedConfig(ctx.from.id);
  const keyboard = new InlineKeyboard()
    .text("✏️ Update", `feedcfg:edit:${field}`)
    .text("✖ Cancel", "feedcfg:cancel");
  const fieldHelp = feedFieldHelp(field);
  await ctx.reply(`⚙️ ${feedFieldLabel(field)}\n\nCurrent value: <code>${escapeHtml(feedFieldValue(current, field))}</code>\nExample input: <code>${escapeHtml(feedFieldExample(field))}</code>${fieldHelp ? `\n\n${fieldHelp}` : ""}\n\nChoose Update to enter a new value, or Cancel to leave it unchanged.`, { parse_mode: "HTML", reply_markup: keyboard });
});
bot.callbackQuery(/^feedcfg:edit:(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const field = ctx.match[1] as FeedConfigField;
  if (!feedConfigFields.includes(field)) return;
  const current = await getUserFeedConfig(ctx.from.id);
  pendingFeedConfig.set(ctx.from.id, field);
  const fieldHelp = feedFieldHelp(field);
  await ctx.reply(`Enter the new value for ${feedFieldLabel(field)}.\nCurrent value: ${feedFieldValue(current, field)}\n${fieldHelp ? `${fieldHelp}\n` : ""}Example: ${feedFieldExample(field)}\n\nSend /cancel to stop.`, { reply_markup: feedConfigKeyboard });
});
bot.callbackQuery("feedcfg:cancel", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.from) {
    pendingFeedConfig.delete(ctx.from.id);
    pendingGmgnApiKey.delete(ctx.from.id);
  }
  await replyFeedConfig(ctx);
});

export function setLatestScreeningStatus(message: string): void {
  latestScreeningProgress = undefined;
  latestScreeningReport = undefined;
  latestScreeningStatus = message;
  scheduleScreeningStatusRefresh(0, true);
}

export function setLatestScreeningProgress(progress: ScreeningStatusProgress): void {
  latestScreeningProgress = progress;
  scheduleScreeningStatusRefresh();
}

export function setLatestScreeningReport(report: ScreeningStatusReport): void {
  latestScreeningProgress = undefined;
  latestScreeningReport = report;
  scheduleScreeningStatusRefresh(0, true);
}

export async function notifyNewToken(token: TokenListItem, recipientIds?: readonly number[]): Promise<void> {
  const userIds = recipientIds ?? await listTelegramUserIds();
  // The literal "<=" in the header must be HTML-escaped, otherwise Telegram's HTML parser
  // treats "<" as a tag start and rejects the whole message (verified via GrammyError 400 in logs).
  const header = escapeHtml(`✅ ${displayChain(token.chain, token.launchpad)} token reached 100% bonding curve (bundler <= 20%, DEX paid)!`);
  for (const userId of userIds) {
    try {
      const feed = await getUserFeedConfig(userId);
      const initialRejections = getFeedFilterRejections(feed, token, "completed");
      if (initialRejections.length) {
        console.info(`Feed notification filtered | stage=completed | user=${userId} | token=${token.address} | reasons=${initialRejections.join(",")}`);
        continue;
      }
      const message = `${header}\n\n${renderTokenRow(token, new Date(), feed.antiRugEnabled ? feed : undefined)}`;
      await bot.api.sendMessage(userId, message, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
      console.info(`Feed notification sent | stage=completed | user=${userId} | token=${token.address}`);
    } catch (error) {
      console.error(`Gagal mengirim notifikasi ke Telegram user ${userId}:`, error);
    }
  }
}

export async function notifyNewUnboundedToken(token: UnboundedTokenListItem, recipientIds?: readonly number[]): Promise<void> {
  const userIds = recipientIds ?? await listTelegramUserIds();
  const stonkLaunchpad = token.launchpad === "stonkfun" || token.chain === "stonk";
  const header = escapeHtml(stonkLaunchpad
    ? "📈 Stonk launch passed CA security checks"
    : `🚀 ${displayChain(token.chain, token.launchpad)} unbounded token detected (bonding curve below 100%, DEX paid, organic)!`);
  for (const userId of userIds) {
    try {
      const feed = await getUserFeedConfig(userId);
      const initialRejections = getFeedFilterRejections(feed, token, "unbounded");
      if (initialRejections.length) {
        console.info(`Feed notification filtered | stage=unbounded | user=${userId} | token=${token.address} | reasons=${initialRejections.join(",")}`);
        continue;
      }
      const message = `${header}\n\n${renderUnboundedTokenRow(token, new Date(), feed.antiRugEnabled ? feed : undefined)}`;
      await bot.api.sendMessage(userId, message, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
      console.info(`Feed notification sent | stage=unbounded | user=${userId} | token=${token.address}`);
    } catch (error) {
        console.error(`Gagal mengirim notifikasi unbounded ke Telegram user ${userId}:`, error);
    }
  }
}

export async function notifyAutoTradeResult(telegramId: bigint, notification: AutoTradeNotification): Promise<void> {
  try {
    await bot.api.sendMessage(telegramId.toString(), formatAutoTradeNotification(notification), { reply_markup: menuKeyboard });
  } catch (notificationError) {
    console.error(`Failed to send auto-trade result notification to Telegram ID ${telegramId}:`, notificationError);
  }
}

export { bot };
