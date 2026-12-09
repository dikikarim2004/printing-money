import { Prisma, PrismaClient } from "@prisma/client";
import type { DiscoveredToken, TokenListItem, UnboundedDiscoveredToken, UnboundedTokenListItem } from "./types.js";
import type { SocialEnrichment } from "./enrichment.js";
import { generateWallet, generateWalletForChain } from "./wallet.js";
import type { SupportedChain } from "./types.js";
import { config } from "./config.js";
import { attachSecurityResult, type TokenSecurityResult } from "./security.js";
import { resolveGmgnApiKey } from "./gmgn-credentials.js";

export const prisma = new PrismaClient();
export const pumpUrl = (address: string) => `https://pump.fun/coin/${encodeURIComponent(address)}`;
export const tokenUrl = (chain: string, address: string, launchpad?: string) => {
  if (launchpad === "stonkfun" || chain === "stonk") return `https://stonkfun.xyz/token/${encodeURIComponent(address)}`;
  if (launchpad === "pumpfun" && chain === config.GMGN_CHAIN) return pumpUrl(address);
  if (chain === config.GMGN_CHAIN) return `https://solscan.io/token/${encodeURIComponent(address)}`;
  const template = config.ROBINHOOD_TOKEN_URL_TEMPLATE;
  if (/gmgn\.ai\.robinhood|ponsfamily/i.test(template)) return pumpUrl(address);
  return template.replaceAll("{chain}", encodeURIComponent(chain)).replaceAll("{address}", encodeURIComponent(address));
};

function normalizedTokenData(rawData: unknown, chain: string, launchpad?: string): Prisma.InputJsonValue {
  const parsed = JSON.parse(JSON.stringify(rawData)) as unknown;
  const source = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : { sourceData: parsed };
  const resolvedLaunchpad = launchpad ?? (chain === "stonk" ? "stonkfun" : "unknown");
  return { ...source, _feedSource: resolvedLaunchpad } as Prisma.InputJsonValue;
}

function launchpadWhere(source?: string) {
  if (source === "stonk" || source === "STONK" || source === "stonkfun") {
    return { OR: [
      { chain: "stonk" },
      { chain: "sol", rawData: { path: ["_feedSource"], equals: "stonkfun" } }
    ] };
  }
  if (source === "sol" || source === "SOLANA" || source === "PUMPFUN" || source === "pumpfun") {
    return { OR: [{ chain: "sol" }, { chain: "stonk" }] };
  }
  return source ? { chain: source } : {};
}

function storedLaunchpad(chain: string, rawData: Prisma.JsonValue): "pumpfun" | "stonkfun" | "unknown" {
  if (chain === "stonk") return "stonkfun";
  if (rawData !== null && typeof rawData === "object" && !Array.isArray(rawData)) {
    const source = (rawData as Record<string, Prisma.JsonValue>)._feedSource;
    if (source === "stonkfun" || source === "pumpfun") return source;
  }
  return "unknown";
}

export async function getUnboundedVolumes(tokens: Array<{ address: string; chain: string }>): Promise<Map<string, number | null>> {
  if (!tokens.length) return new Map();
  const rows = await prisma.tokenUnboundedFilter.findMany({ where: { OR: tokens.map((token) => ({ address: token.address, chain: token.chain })) }, select: { address: true, chain: true, jumlah_volume: true } });
  return new Map(rows.map((row) => [`${row.chain}:${row.address}`, row.jumlah_volume]));
}

export async function saveToken(token: DiscoveredToken, social: SocialEnrichment, preCompletionVolume?: number | null, athMarketCap?: number | null): Promise<{ isNew: boolean }> {
  const rawData = normalizedTokenData(token.rawData, token.chain ?? config.GMGN_CHAIN, token.launchpad);
  const chain = token.chain ?? config.GMGN_CHAIN;
  const existing = await prisma.token.findUnique({ where: { address_chain: { address: token.address, chain } }, select: { address: true } });
  // Volume must reflect the value while the bonding curve was still <100% (verified: the "completed" category's
  // volume_24h keeps rising after migration to a DEX, e.g. 197845.82 -> 197853.46 within 2 minutes on a live
  // token), so it is only set on first creation and never overwritten by later re-scans of the same token.
  const initialVolume = preCompletionVolume ?? token.volume24h ?? null;
  await prisma.token.upsert({
    where: { address_chain: { address: token.address, chain } },
    // marketCap is frozen at the 100%-completion snapshot (same rationale as jumlah_volume above); a reported
    // athMarketCap refreshes the stored all-time high, while an unavailable lookup preserves the last value.
    create: { address: token.address, chain, symbol: token.symbol, name: token.name, bondingAt: token.bondingAt, isOnCurve: token.isOnCurve, pumpUrl: tokenUrl(chain, token.address, token.launchpad), twitterUrl: social.twitterUrl ?? token.twitterUrl, xMentionCount: social.xMentionCount, jumlah_volume: initialVolume, rugRatio: token.rugRatio, marketCap: token.marketCap ?? null, athMarketCap: athMarketCap ?? null, tokenCreatedAt: token.tokenCreatedAt, rawData },
    update: { chain, symbol: token.symbol, name: token.name, bondingAt: token.bondingAt, isOnCurve: token.isOnCurve, pumpUrl: tokenUrl(chain, token.address, token.launchpad), twitterUrl: social.twitterUrl ?? token.twitterUrl, xMentionCount: social.xMentionCount, rugRatio: token.rugRatio, ...(athMarketCap !== undefined ? { athMarketCap } : {}), rawData }
  });
  return { isNew: !existing };
}

export async function updateStoredAthMarketCap(address: string, chain: string, athMarketCap: number, feed: "completed" | "unbounded"): Promise<void> {
  if (!Number.isFinite(athMarketCap)) throw new Error("Cannot store a non-finite ATH market cap");
  const result = feed === "completed"
    ? await prisma.token.updateMany({ where: { address, chain }, data: { athMarketCap } })
    : await prisma.tokenUnboundedFilter.updateMany({ where: { address, chain }, data: { athMarketCap } });
  if (result.count !== 1) throw new Error(`Expected one ${feed} token row for ${chain}:${address}, updated ${result.count}`);
}

export async function updateStoredTokenSecurity(address: string, chain: string, result: TokenSecurityResult, feed: "completed" | "unbounded"): Promise<void> {
  if (feed === "completed") {
    const where = { address_chain: { address, chain } };
    const existing = await prisma.token.findUnique({ where, select: { rawData: true } });
    if (!existing) return;
    const rawData = JSON.parse(JSON.stringify(attachSecurityResult(existing.rawData, result))) as Prisma.InputJsonValue;
    await prisma.token.update({ where, data: { rawData } });
    return;
  }

  const where = { address_chain: { address, chain } };
  const existing = await prisma.tokenUnboundedFilter.findUnique({ where, select: { rawData: true } });
  if (!existing) return;
  const rawData = JSON.parse(JSON.stringify(attachSecurityResult(existing.rawData, result))) as Prisma.InputJsonValue;
  await prisma.tokenUnboundedFilter.update({ where, data: { rawData } });
}

export async function registerChat(chatId: number): Promise<void> {
  await prisma.chat.upsert({ where: { chatId: BigInt(chatId) }, create: { chatId: BigInt(chatId) }, update: {} });
}

export async function registerTelegramUser(telegramId: number, username?: string) {
  const wallet = generateWallet();
  const user = await prisma.telegramUser.upsert({
    where: { telegramId: BigInt(telegramId) },
    create: { telegramId: BigInt(telegramId), username, walletAddress: wallet.address, encryptedPrivateKey: wallet.encryptedPrivateKey },
    update: { username }
  });
  await prisma.userFeedConfig.upsert({ where: { telegramId: BigInt(telegramId) }, create: { telegramId: BigInt(telegramId), chain: "SOLANA" }, update: {} });
  await ensureChainWallets(telegramId);
  return user;
}

export async function ensureChainWallets(telegramId: number): Promise<void> {
  const legacyUser = await prisma.telegramUser.findUnique({ where: { telegramId: BigInt(telegramId) }, select: { walletAddress: true, encryptedPrivateKey: true } });
  if (legacyUser) {
    await prisma.wallet.upsert({
      where: { telegramId_walletAddress: { telegramId: BigInt(telegramId), walletAddress: legacyUser.walletAddress } },
      create: { telegramId: BigInt(telegramId), chain: "SOLANA", label: "Legacy SOL wallet", walletAddress: legacyUser.walletAddress, encryptedPrivateKey: legacyUser.encryptedPrivateKey },
      update: {}
    });
  }
  for (const chain of ["SOLANA"] as const) {
    const exists = await prisma.wallet.findFirst({ where: { telegramId: BigInt(telegramId), chain }, select: { id: true } });
    if (exists) continue;
    const wallet = generateWalletForChain(chain);
    await prisma.wallet.create({ data: { telegramId: BigInt(telegramId), chain, label: `${chain} wallet`, walletAddress: wallet.address, encryptedPrivateKey: wallet.encryptedPrivateKey } });
  }
}

export async function ensureAllUserChainWallets(): Promise<void> {
  const users = await prisma.telegramUser.findMany({ select: { telegramId: true } });
  for (const user of users) await ensureChainWallets(Number(user.telegramId));
}

export function getTelegramUser(telegramId: number) {
  return prisma.telegramUser.findUnique({ where: { telegramId: BigInt(telegramId) } });
}

export function getUserFeedConfig(telegramId: number) {
  return prisma.userFeedConfig.upsert({ where: { telegramId: BigInt(telegramId) }, create: { telegramId: BigInt(telegramId), chain: "SOLANA" }, update: {} });
}

export async function getUserGmgnApiKey(telegramId: number): Promise<string | undefined> {
  const feed = await getUserFeedConfig(telegramId);
  return resolveGmgnApiKey(feed.gmgnApiKeyEncrypted);
}

export function updateUserFeedConfig(telegramId: number, data: Record<string, unknown>) {
  return prisma.userFeedConfig.update({ where: { telegramId: BigInt(telegramId) }, data });
}

export function listUserFeedConfigs() {
  return prisma.userFeedConfig.findMany();
}

export function listWallets(telegramId: number) {
  return prisma.wallet.findMany({ where: { telegramId: BigInt(telegramId) }, orderBy: [{ chain: "asc" }, { createdAt: "asc" }] });
}

export async function getActiveWallet(telegramId: number, chain: SupportedChain) {
  const feed = await getUserFeedConfig(telegramId);
  const activeWalletId = chain === "SOLANA" ? feed.activeSolanaWalletId : feed.activeRobinhoodWalletId;
  if (activeWalletId) {
    const wallet = await getWallet(telegramId, activeWalletId);
    if (wallet?.chain === chain) return wallet;
  }
  return (await listWallets(telegramId)).find((wallet) => wallet.chain === chain);
}

export async function setActiveWallet(telegramId: number, walletId: string): Promise<void> {
  const wallet = await getWallet(telegramId, walletId);
  if (!wallet) throw new Error("Wallet not found for this Telegram user");
  await getUserFeedConfig(telegramId);
  const field = wallet.chain === "SOLANA" ? "activeSolanaWalletId" : wallet.chain === "ROBINHOOD" ? "activeRobinhoodWalletId" : null;
  if (!field) throw new Error(`Unsupported wallet chain: ${wallet.chain}`);
  await prisma.userFeedConfig.update({ where: { telegramId: BigInt(telegramId) }, data: { [field]: wallet.id } });
}

export function getWallet(telegramId: number, walletId: string) {
  return prisma.wallet.findFirst({ where: { id: walletId, telegramId: BigInt(telegramId) } });
}

export function addWallet(telegramId: number, chain: SupportedChain, walletAddress: string, encryptedPrivateKey: string, label?: string) {
  return prisma.wallet.create({ data: { telegramId: BigInt(telegramId), chain, walletAddress, encryptedPrivateKey, label } });
}

export function getTraderConfig(telegramId: number) {
  return prisma.konfigTrader.upsert({
    where: { telegramId: BigInt(telegramId) },
    create: { telegramId: BigInt(telegramId) },
    update: {}
  });
}

export function updateTraderConfig(telegramId: number, data: {
  solAmountTradePerPosition?: number;
  ethAmountTradePerPosition?: number;
  autoTradeFeed?: string;
  maxTradePositions?: number;
  takeProfit1SellPercent?: number;
  takeProfit1TargetPercent?: number;
  takeProfit2TargetPercent?: number;
  autoSellMcapIncreasePercent?: number;
  autoSellMcapDecreasePercent?: number;
  heliusApiKey?: string | null;
  heliusRpcUrl?: string;
  statusAutoTradeBot?: boolean;
  statusDryRun?: boolean;
}) {
  return prisma.konfigTrader.update({ where: { telegramId: BigInt(telegramId) }, data });
}

export function listOpenTradePositions(telegramId: number, chain?: string) {
  return prisma.tradePosition.findMany({
    where: {
      telegramId: BigInt(telegramId),
      status: "OPEN",
      ...(chain === "sol" ? { chain: { in: ["sol", "stonk"] } } : chain ? { chain } : {})
    },
    orderBy: { createdAt: "desc" }
  });
}

export function findOpenTradePositionById(telegramId: number, positionId: string) {
  return prisma.tradePosition.findFirst({
    where: { id: positionId, telegramId: BigInt(telegramId), status: "OPEN" }
  });
}

export function listAutoTradeConfigs() {
  return prisma.konfigTrader.findMany({ where: { statusAutoTradeBot: true } });
}

export function countOpenTradePositions(telegramId: bigint, chain?: string) {
  return prisma.tradePosition.count({ where: { telegramId, status: "OPEN", ...(chain === "sol" ? { chain: { in: ["sol", "stonk"] } } : chain ? { chain } : {}) } });
}

export function findOpenTradePosition(telegramId: bigint, tokenAddress: string, chain?: string) {
  return prisma.tradePosition.findFirst({ where: { telegramId, tokenAddress, status: "OPEN", ...(chain === "sol" ? { chain: { in: ["sol", "stonk"] } } : chain ? { chain } : {}) } });
}

export function createTradePosition(data: {
  chain?: string;
  txHash?: string;
  telegramId: bigint;
  amountSol: number;
  amountNative?: number;
  nativeSymbol?: string;
  tokenPrice: number;
  tokenSymbol?: string;
  tokenAddress: string;
  tokenAmount: number;
  tokenDecimals: number;
}) {
  return prisma.tradePosition.create({ data });
}

export function updateTradePosition(id: string, data: {
  tokenAmount?: number;
  currentPriceSol?: number;
  takeProfit1Sol?: number;
  takeProfit2Sol?: number;
  takeProfit1Executed?: boolean;
  takeProfit2Executed?: boolean;
  takeProfit1TxHash?: string;
  takeProfit2TxHash?: string;
  status?: "OPEN" | "CLOSE";
  lastPriceAt?: Date;
}) {
  return prisma.tradePosition.update({ where: { id }, data });
}

export async function listChatIds(): Promise<number[]> {
  const chats = await prisma.chat.findMany({ select: { chatId: true } });
  return chats.map((chat) => Number(chat.chatId));
}

export async function listTelegramUserIds(): Promise<number[]> {
  const users = await prisma.telegramUser.findMany({ select: { telegramId: true } });
  return users.map((user) => Number(user.telegramId));
}

export async function listTokens(order: "time" | "mentions", page: number, pageSize = 10, withinHours?: number, minVolume?: number, source?: string): Promise<TokenListItem[]> {
  const where = {
    ...launchpadWhere(source),
    ...(withinHours ? { bondingAt: { gte: new Date(Date.now() - withinHours * 60 * 60 * 1000) } } : {}),
    ...(minVolume ? { jumlah_volume: { gte: minVolume } } : {}),
    ...approvedSecurityFilter
  };
  const tokens = await prisma.token.findMany({
    where,
    orderBy: order === "mentions" ? [{ xMentionCount: "desc" }, { bondingAt: "desc" }] : { bondingAt: "desc" },
    skip: order === "time" ? Math.max(0, page - 1) * pageSize : 0,
    take: order === "time" ? pageSize : 10
  });
  return tokens.map((token) => ({ ...token, launchpad: storedLaunchpad(token.chain, token.rawData), symbol: token.symbol ?? undefined, name: token.name ?? undefined, rugRatio: token.rugRatio ?? undefined, marketCap: token.marketCap ?? undefined, twitterUrl: token.twitterUrl ?? undefined, websiteUrl: token.websiteUrl ?? undefined }));
}

export function hasNextPage(page: number, pageSize = 10, withinHours?: number, minVolume?: number, source?: string): Promise<boolean> {
  const where = {
    ...launchpadWhere(source),
    ...(withinHours ? { bondingAt: { gte: new Date(Date.now() - withinHours * 60 * 60 * 1000) } } : {}),
    ...(minVolume ? { jumlah_volume: { gte: minVolume } } : {}),
    ...approvedSecurityFilter
  };
  return prisma.token.count({ where }).then((count) => count > page * pageSize);
}

export async function saveUnboundedToken(token: UnboundedDiscoveredToken, social: SocialEnrichment, athMarketCap?: number | null): Promise<{ isNew: boolean }> {
  const rawData = normalizedTokenData(token.rawData, token.chain ?? config.GMGN_CHAIN, token.launchpad);
  const chain = token.chain ?? config.GMGN_CHAIN;
  const launchpad = token.launchpad ?? (chain === "stonk" ? "stonkfun" : "unknown");
  const existing = await prisma.tokenUnboundedFilter.findUnique({ where: { address_chain: { address: token.address, chain } }, select: { address: true } });
  await prisma.tokenUnboundedFilter.upsert({
    where: { address_chain: { address: token.address, chain } },
    create: { address: token.address, chain, symbol: token.symbol, name: token.name, progress: token.progress, rugRatio: token.rugRatio, marketCap: token.marketCap ?? null, athMarketCap: athMarketCap ?? null, pumpUrl: tokenUrl(chain, token.address, launchpad), twitterUrl: social.twitterUrl ?? token.twitterUrl, xMentionCount: social.xMentionCount, jumlah_volume: token.volume24h, tokenCreatedAt: token.tokenCreatedAt, rawData },
    update: { chain, symbol: token.symbol, name: token.name, progress: token.progress, rugRatio: token.rugRatio, marketCap: token.marketCap ?? null, ...(athMarketCap !== undefined ? { athMarketCap } : {}), pumpUrl: tokenUrl(chain, token.address, launchpad), twitterUrl: social.twitterUrl ?? token.twitterUrl, xMentionCount: social.xMentionCount, jumlah_volume: token.volume24h, rawData }
  });
  return { isNew: !existing };
}

const approvedSecurityFilter = { rawData: { path: ["_securityCheck", "safe"], equals: true } };
const excludeStonkUnboundedSource = {
  NOT: {
    OR: [
      { chain: "stonk" },
      { rawData: { path: ["_feedSource"], equals: "stonkfun" } }
    ]
  }
};

export async function listUnboundedTokens(page: number, pageSize = 10, minVolume?: number, source?: string): Promise<UnboundedTokenListItem[]> {
  const where = { ...launchpadWhere(source), ...excludeStonkUnboundedSource, ...(minVolume !== undefined ? { jumlah_volume: { gte: minVolume } } : {}), ...approvedSecurityFilter };
  const tokens = await prisma.tokenUnboundedFilter.findMany({
    where,
    orderBy: { createdAt: "desc" },
    skip: Math.max(0, page - 1) * pageSize,
    take: pageSize
  });
  return tokens.map((token) => ({ ...token, launchpad: storedLaunchpad(token.chain, token.rawData), symbol: token.symbol ?? undefined, name: token.name ?? undefined, rugRatio: token.rugRatio ?? undefined, marketCap: token.marketCap ?? undefined, twitterUrl: token.twitterUrl ?? undefined, websiteUrl: token.websiteUrl ?? undefined }));
}

export function hasNextUnboundedPage(page: number, pageSize = 10, minVolume?: number, source?: string): Promise<boolean> {
  const where = { ...launchpadWhere(source), ...excludeStonkUnboundedSource, ...(minVolume !== undefined ? { jumlah_volume: { gte: minVolume } } : {}), ...approvedSecurityFilter };
  return prisma.tokenUnboundedFilter.count({ where }).then((count) => count > page * pageSize);
}

// Point 2: "Top mention X" now combines both the 100%-completed Token table and the not-yet-100%
// TokenUnboundedFilter table, sorted DESC by xMentionCount across both.
export async function listTopMentions(limit = 10, source?: string): Promise<Array<TokenListItem | UnboundedTokenListItem>> {
  const sourceWhere = launchpadWhere(source);
  const [tokens, unboundedTokens] = await Promise.all([
    prisma.token.findMany({ where: { ...sourceWhere, ...approvedSecurityFilter, xMentionCount: { not: null } }, orderBy: { xMentionCount: "desc" }, take: limit }),
    prisma.tokenUnboundedFilter.findMany({ where: { ...sourceWhere, ...excludeStonkUnboundedSource, ...approvedSecurityFilter, xMentionCount: { not: null } }, orderBy: { xMentionCount: "desc" }, take: limit })
  ]);
  const mappedTokens: TokenListItem[] = tokens.map((token) => ({ ...token, launchpad: storedLaunchpad(token.chain, token.rawData), symbol: token.symbol ?? undefined, name: token.name ?? undefined, rugRatio: token.rugRatio ?? undefined, marketCap: token.marketCap ?? undefined, twitterUrl: token.twitterUrl ?? undefined, websiteUrl: token.websiteUrl ?? undefined }));
  const mappedUnbounded: UnboundedTokenListItem[] = unboundedTokens.map((token) => ({ ...token, launchpad: storedLaunchpad(token.chain, token.rawData), symbol: token.symbol ?? undefined, name: token.name ?? undefined, rugRatio: token.rugRatio ?? undefined, marketCap: token.marketCap ?? undefined, twitterUrl: token.twitterUrl ?? undefined, websiteUrl: token.websiteUrl ?? undefined }));
  return [...mappedTokens, ...mappedUnbounded]
    .sort((a, b) => (b.xMentionCount ?? 0) - (a.xMentionCount ?? 0))
    .slice(0, limit);
}
