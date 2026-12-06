import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { config } from "./config.js";
import type { DiscoveredToken, UnboundedDiscoveredToken } from "./types.js";
import { evaluateTokenSecurity, type TokenSecurityResult } from "./security.js";

const execFileAsync = promisify(execFile);
const gmgnBlockedUntil = new Map<string, number>();
const gmgnLastRequestAt = new Map<string, number>();
const gmgnRequestQueues = new Map<string, Promise<void>>();
const MIN_GMGN_REQUEST_DELAY_MS = 10_000;
const tokenSecurityCache = new Map<string, { expiresAt: number; result: TokenSecurityResult }>();
const pendingTokenSecurity = new Map<string, Promise<TokenSecurityResult>>();

export function gmgnCredentialScope(apiKey?: string): string {
  const effectiveApiKey = apiKey ?? config.GMGN_API_KEY;
  return effectiveApiKey
    ? createHash("sha256").update(effectiveApiKey).digest("hex")
    : "no-api-key";
}

export function isGmgnCoolingDown(apiKey?: string): boolean {
  return Date.now() < (gmgnBlockedUntil.get(gmgnCredentialScope(apiKey)) ?? 0);
}

export function safeGmgnErrorMessage(error: unknown, apiKey?: string): string {
  let message = error instanceof Error ? error.message : String(error);
  const keys = new Set([apiKey, config.GMGN_API_KEY].filter((key): key is string => Boolean(key)));
  for (const key of keys) message = message.replaceAll(key, "[redacted]");
  return message;
}

async function runGmgn(args: string[], apiKey?: string): Promise<string> {
  const effectiveApiKey = apiKey ?? config.GMGN_API_KEY;
  const scope = gmgnCredentialScope(effectiveApiKey);
  const previous = gmgnRequestQueues.get(scope) ?? Promise.resolve();
  let release!: () => void;
  gmgnRequestQueues.set(scope, new Promise<void>((resolve) => { release = resolve; }));
  await previous;
  try {
    const blockedUntil = gmgnBlockedUntil.get(scope) ?? 0;
    if (Date.now() < blockedUntil) throw new Error(`GMGN request cooldown active until ${new Date(blockedUntil).toISOString()}`);
    const requestDelayMs = Math.max(MIN_GMGN_REQUEST_DELAY_MS, config.GMGN_REQUEST_DELAY_MS);
    const lastRequestAt = gmgnLastRequestAt.get(scope) ?? 0;
    const waitMs = Math.max(0, requestDelayMs - (Date.now() - lastRequestAt));
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    const latestBlockedUntil = gmgnBlockedUntil.get(scope) ?? 0;
    if (Date.now() < latestBlockedUntil) throw new Error(`GMGN request cooldown active until ${new Date(latestBlockedUntil).toISOString()}`);
    const { stdout } = await execFileAsync(config.GMGN_CLI_BIN, args, {
      env: { ...process.env, ...(effectiveApiKey ? { GMGN_API_KEY: effectiveApiKey } : {}) },
      maxBuffer: 10 * 1024 * 1024
    });
    return stdout;
  } catch (error) {
    const detail = safeGmgnErrorMessage(error, effectiveApiKey);
    if (/HTTP 429|RATE_LIMIT_BANNED|rate limit/i.test(detail)) {
      gmgnBlockedUntil.set(scope, Math.max(gmgnBlockedUntil.get(scope) ?? 0, Date.now() + config.GMGN_RATE_LIMIT_COOLDOWN_MS));
      console.error(`GMGN rate limit detected | credential=${scope.slice(0, 12)} | requests using this key paused for at least ${config.GMGN_RATE_LIMIT_COOLDOWN_MS}ms`);
    }
    throw error;
  } finally {
    gmgnLastRequestAt.set(scope, Date.now());
    release();
  }
}

export async function checkTokenSecurity(chain: string, address: string, forceFresh = false, apiKey?: string): Promise<TokenSecurityResult> {
  const credentialScope = gmgnCredentialScope(apiKey);
  const cacheKey = `${credentialScope}:${chain}:${address}`;
  const cached = tokenSecurityCache.get(cacheKey);
  if (!forceFresh && cached && cached.expiresAt > Date.now()) return cached.result;
  const pending = pendingTokenSecurity.get(cacheKey);
  if (pending) return pending;

  const request = (async () => {
    try {
      const stdout = await runGmgn(["token", "security", "--chain", chain, "--address", address, "--raw"], apiKey);
      const result = evaluateTokenSecurity(JSON.parse(stdout) as unknown, chain);
      tokenSecurityCache.set(cacheKey, { expiresAt: Date.now() + 60_000, result });
      return result;
    } catch (error) {
      console.error(`GMGN CA security check failed for ${chain}:${address}: ${safeGmgnErrorMessage(error, apiKey)}`);
      const result = { safe: false, reasons: ["security check could not be completed"] };
      tokenSecurityCache.set(cacheKey, { expiresAt: Math.max(Date.now() + 30_000, gmgnBlockedUntil.get(credentialScope) ?? 0), result });
      return result;
    } finally {
      pendingTokenSecurity.delete(cacheKey);
    }
  })();
  pendingTokenSecurity.set(cacheKey, request);
  return request;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : null;
}

// GMGN CLI `market trenches --raw` returns { new_creation: [...], near_completion: [...], completed: [...] },
// not a generic data/tokens/list/rows/result envelope. near_completion progress is always < 1 (verified 0.49-0.92);
// only completed holds tokens that reached 100% bonding curve progress (launchpad_status 1, complete_timestamp > 0).
const ON_CURVE_CATEGORIES = ["completed"] as const;

function recordsFromPayload(payload: unknown, categories: readonly string[]): Record<string, unknown>[] {
  if (Array.isArray(payload)) return payload.reduce<Record<string, unknown>[]>((records, item) => {
    const record = asRecord(item);
    if (record) records.push(record);
    return records;
  }, []);
  const root = asRecord(payload);
  if (!root) return [];
  // A token can legitimately appear in more than one category simultaneously (verified live: the same address
  // listed in both new_creation and near_completion at once), so records are deduplicated by address to avoid
  // redundant downstream DexScreener/fxtwitter/GMGN-token-info calls for the same token.
  const seenAddresses = new Set<string>();
  const records: Record<string, unknown>[] = [];
  for (const category of categories) {
    const value = root[category];
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      const record = asRecord(item);
      if (!record) continue;
      const address = record.address;
      if (typeof address === "string") {
        if (seenAddresses.has(address)) {
          const existing = records.find((candidate) => candidate.address === address);
          if (existing) {
            const existingCategories = Array.isArray(existing._gmgnCategories) ? existing._gmgnCategories as string[] : [];
            existing._gmgnCategories = [...existingCategories, category];
          }
          continue;
        }
        seenAddresses.add(address);
      }
      records.push({ ...record, _gmgnCategories: [category] });
    }
  }
  return records;
}

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function parseDate(value: unknown): Date | null {
  if (typeof value === "number") {
    const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
    const date = new Date(milliseconds);
    return Number.isNaN(date.valueOf()) ? null : date;
  }
  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.valueOf()) ? null : date;
  }
  return null;
}

export function hasVolumeAtLeast(record: Record<string, unknown>, minVolume: number): boolean {
  const volume = typeof record.volume_24h === "number" ? record.volume_24h : Number(record.volume_24h);
  return Number.isFinite(volume) && volume >= minVolume;
}

// GMGN's chain slugs (sol, eth, bsc, base) differ from DexScreener's chainId slugs; only "sol" -> "solana"
// is verified against this app's actual GMGN_CHAIN config, others pass through best-effort.
const DEXSCREENER_CHAIN_IDS: Record<string, string> = { sol: "solana", eth: "ethereum", bsc: "bsc", base: "base" };

type DexScreenerOrder = { type?: unknown; status?: unknown };
type DexScreenerOrdersResponse = { orders?: DexScreenerOrder[] };
// `checked=false` means the API call failed/was rate-limited (HTTP not-ok or network error) and paid status
// could not actually be verified; callers must not treat that as "confirmed not paid".
type DexPaidCheck = { paid: boolean; checked: boolean };

// https://docs.dexscreener.com/api/reference#get-orders-v1-chainid-tokenaddress
// Verified live: a dex-paid token returns orders:[{type:"tokenProfile",status:"approved",...}];
// an unpaid token returns orders:[] (and boosts:[]).
async function isDexScreenerPaid(chain: string, address: string): Promise<DexPaidCheck> {
  const chainId = DEXSCREENER_CHAIN_IDS[chain] ?? chain;
  try {
    const response = await fetch(`https://api.dexscreener.com/orders/v1/${chainId}/${address}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) {
      console.error(`DexScreener orders check returned HTTP ${response.status} for ${address}`);
      return { paid: false, checked: false };
    }
    const body = await response.json() as DexScreenerOrdersResponse;
    const paid = Array.isArray(body.orders) && body.orders.some((order) => order.type === "tokenProfile" && order.status === "approved");
    return { paid, checked: true };
  } catch (error) {
    console.error(`DexScreener orders check failed for ${address}:`, error);
    return { paid: false, checked: false };
  }
}

// Concurrency=5 still triggered sustained HTTP 429s from DexScreener (observed live), so requests are now
// issued strictly one at a time with spacing, targeting DexScreener's documented ~60 req/min public API limit.
async function mapSequentialWithDelay<T, R>(items: T[], delayMs: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (const item of items) {
    results.push(await fn(item));
    if (results.length < items.length) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return results;
}

// GMGN `token info --raw` exposes `ath_price` (all-time-high PRICE for this specific token), which is not
// present in the `market trenches` payload used for discovery. Verified live: 5 rapid successive calls all
// succeeded with no rate limiting. `ath_price * totalSupply` (from the trenches record) gives the ATH market cap.
export async function fetchAthMarketCap(chain: string, address: string, totalSupply?: number, apiKey?: string): Promise<number | undefined> {
  if (!totalSupply) return undefined;
  try {
    const stdout = await runGmgn(["token", "info", "--chain", chain, "--address", address, "--raw"], apiKey);
    const payload = JSON.parse(stdout) as Record<string, unknown>;
    const athPrice = payload.ath_price;
    if (typeof athPrice !== "number") return undefined;
    return athPrice * totalSupply;
  } catch (error) {
    console.error(`GMGN token info (ATH) lookup failed for ${address}: ${safeGmgnErrorMessage(error, apiKey)}`);
    return undefined;
  }
}

function normalizeToken(
  record: Record<string, unknown>,
  chain = config.GMGN_CHAIN,
  maxBondingAgeHours = config.GMGN_COMPLETED_MAX_BONDING_AGE_HOURS,
  maxTokenAgeHours = config.GMGN_COMPLETED_MAX_TOKEN_AGE_HOURS
): DiscoveredToken | null {
  const address = firstString(record, ["address", "token_address", "tokenAddress", "ca"]);
  // launchpad_status 1 + complete_timestamp > 0 is the verified, authoritative 100%-completed signal;
  // the `progress` field can lag (a few completed tokens report progress < 1), so it is not used here.
  const completeTimestamp = record.complete_timestamp;
  const reachedFullBondingCurve = chain === config.GMGN_CHAIN
    ? record.launchpad_status === 1 && typeof completeTimestamp === "number" && completeTimestamp > 0
    : record.launchpad_status === 1 || record.status === 1 || (typeof completeTimestamp === "number" && completeTimestamp > 0);
  const bondingValue = reachedFullBondingCurve ? completeTimestamp : (record.created_timestamp ?? record.bonding_at ?? record.bondingAt ?? record.bonding_curve_at ?? record.created_at ?? record.createdAt);
  const bondingAt = parseDate(bondingValue);
  const bondingAgeMs = bondingAt ? Date.now() - bondingAt.getTime() : Number.POSITIVE_INFINITY;
  const withinBondingAge = bondingAgeMs >= 0 && bondingAgeMs <= maxBondingAgeHours * 60 * 60 * 1000;
  const tokenCreatedAt = parseDate(record.created_timestamp);
  const tokenAgeMs = tokenCreatedAt ? Date.now() - tokenCreatedAt.getTime() : Number.POSITIVE_INFINITY;
  const isYoungEnough = tokenAgeMs >= 0 && tokenAgeMs <= maxTokenAgeHours * 60 * 60 * 1000;
  // Dex-paid status is now verified live via DexScreener's /orders/v1 endpoint (see discoverBondingCurveTokens),
  // not GMGN's own dexscr_update_link field.
  const isOnCurve = reachedFullBondingCurve && withinBondingAge && isYoungEnough;
  if (!address || !bondingAt || !tokenCreatedAt || !isOnCurve) return null;

  return {
    address,
    symbol: firstString(record, ["symbol", "token_symbol"]),
    name: firstString(record, ["name", "token_name"]),
    bondingAt,
    isOnCurve,
    twitterUrl: firstString(record, ["twitter", "twitter_username", "twitter_url"]),
    twitterStatusPath: firstString(record, ["twitter"]),
    twitterIsTweet: record.twitter_is_tweet === true,
    websiteUrl: firstString(record, ["website", "website_url"]),
    volume24h: typeof record.volume_24h === "number" ? record.volume_24h : undefined,
    rugRatio: typeof record.rug_ratio === "number" ? record.rug_ratio : undefined,
    marketCap: typeof record.market_cap === "number" ? record.market_cap : undefined,
    totalSupply: typeof record.total_supply === "number" ? record.total_supply : undefined,
    tokenCreatedAt,
    rawData: record
  };
}

export function normalizeForTest(record: Record<string, unknown>, chain: string, options: Pick<GmgnRuntimeOptions, "completedMaxBondingAgeHours" | "completedMaxTokenAgeHours"> = {}): DiscoveredToken | null {
  return normalizeToken(record, chain, options.completedMaxBondingAgeHours, options.completedMaxTokenAgeHours);
}

export type DiscoveryResult<T> = { tokens: T[]; reliable: boolean };
export type GmgnRuntimeOptions = {
  chain?: string;
  apiKey?: string;
  completedTypes?: string;
  completedLimit?: number;
  completedMaxBundlerRate?: number;
  completedMaxBondingAgeHours?: number;
  completedMaxTokenAgeHours?: number;
  unboundedTypes?: string;
  unboundedLimit?: number;
  unboundedMaxBundlerRate?: number;
  unboundedMaxRugRatio?: number;
  unboundedMinVolume24h?: number;
  unboundedMaxTokenAgeHours?: number;
};

function selectedCategories(value: string | undefined, defaults: readonly string[]): string[] {
  return value === undefined ? [...defaults] : value.split(",").map((category) => category.trim()).filter(Boolean);
}

export async function discoverBondingCurveTokens(options: GmgnRuntimeOptions = {}): Promise<DiscoveryResult<DiscoveredToken>> {
  // --max-bundler-rate is GMGN's native filter for bundler-held supply and follows the effective user threshold.
  const chain = options.chain ?? config.GMGN_CHAIN;
  const categories = selectedCategories(options.completedTypes, ON_CURVE_CATEGORIES);
  if (!categories.length) return { tokens: [], reliable: true };
  const args = ["market", "trenches", "--chain", chain, "--type", ...categories, ...(chain === config.GMGN_CHAIN ? ["--launchpad-platform", config.GMGN_LAUNCHPAD] : []), "--limit", String(options.completedLimit ?? config.GMGN_COMPLETED_LIMIT), "--max-bundler-rate", String(options.completedMaxBundlerRate ?? config.GMGN_COMPLETED_MAX_BUNDLER_RATE), "--raw"];
  const stdout = await runGmgn(args, options.apiKey);
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    throw new Error("GMGN CLI returned non-JSON output");
  }
  const candidates = recordsFromPayload(payload, categories).map((record) => normalizeToken(record, chain, options.completedMaxBondingAgeHours, options.completedMaxTokenAgeHours)).filter((token): token is DiscoveredToken => token !== null);
  const dexPaidChecks = chain === config.GMGN_CHAIN
    ? await mapSequentialWithDelay(candidates, config.GMGN_DEXSCREENER_REQUEST_DELAY_MS, (token) => isDexScreenerPaid(chain, token.address))
    : candidates.map(() => ({ paid: true, checked: true }));
  const tokens = candidates.filter((_, index) => dexPaidChecks[index].paid && dexPaidChecks[index].checked);
  // "reliable" means every DexScreener check actually completed; a caller must not use an unreliable
  // (rate-limited/failed) result set to prune previously-stored, still-valid data.
  const reliable = dexPaidChecks.every((check) => check.checked);
  return { tokens, reliable };
}
// "Good Unbounded Token": bonding curve can be at any stage (new_creation included, not just near
// completion - verified new_creation records use the same launchpad_status=0/complete_timestamp=0 schema),
// but already dex paid + bundler/rug/volume thresholds are applied by GMGN.
const UNBOUNDED_CATEGORIES = ["new_creation", "near_completion"] as const;
function normalizeUnboundedToken(
  record: Record<string, unknown>,
  chain = config.GMGN_CHAIN,
  maxTokenAgeHours = config.GMGN_UNBOUNDED_MAX_TOKEN_AGE_HOURS
): UnboundedDiscoveredToken | null {
  const address = firstString(record, ["address", "token_address", "tokenAddress", "ca"]);
  const completeTimestamp = record.complete_timestamp;
  const notYetCompleted = chain === config.GMGN_CHAIN
    ? record.launchpad_status === 0 && typeof completeTimestamp === "number" && completeTimestamp === 0
    : record.launchpad_status !== 1 && record.status !== 1 && !(typeof completeTimestamp === "number" && completeTimestamp > 0);
  // is_wash_trading is the CLI's own explicit "organic trading" signal; bundler/rug thresholds are enforced
  // server-side via --max-rug-ratio/--max-bundler-rate. Dex-paid status is verified live
  // via DexScreener's /orders/v1 endpoint in discoverUnboundedTokens, not GMGN's dexscr_update_link field.
  const isOrganic = record.is_wash_trading === false;
  const tokenCreatedAt = parseDate(record.created_timestamp);
  const tokenAgeMs = tokenCreatedAt ? Date.now() - tokenCreatedAt.getTime() : Number.POSITIVE_INFINITY;
  const isYoungEnough = tokenAgeMs >= 0 && tokenAgeMs <= maxTokenAgeHours * 60 * 60 * 1000;
  if (!address || !notYetCompleted || !isOrganic || !tokenCreatedAt || !isYoungEnough) return null;
  const progress = typeof record.progress === "number" ? record.progress : 0;
  const rugRatio = typeof record.rug_ratio === "number" ? record.rug_ratio : undefined;

  return {
    address,
    symbol: firstString(record, ["symbol", "token_symbol"]),
    name: firstString(record, ["name", "token_name"]),
    progress,
    rugRatio,
    twitterUrl: firstString(record, ["twitter", "twitter_username", "twitter_url"]),
    twitterStatusPath: firstString(record, ["twitter"]),
    twitterIsTweet: record.twitter_is_tweet === true,
    websiteUrl: firstString(record, ["website", "website_url"]),
    volume24h: typeof record.volume_24h === "number" ? record.volume_24h : undefined,
    marketCap: typeof record.market_cap === "number" ? record.market_cap : undefined,
    totalSupply: typeof record.total_supply === "number" ? record.total_supply : undefined,
    tokenCreatedAt,
    rawData: record
  };
}

export async function discoverUnboundedTokens(options: GmgnRuntimeOptions = {}): Promise<DiscoveryResult<UnboundedDiscoveredToken>> {
  // Server-side thresholds use the widest user settings to avoid hiding candidates from less restrictive feeds.
  const chain = options.chain ?? config.GMGN_CHAIN;
  const minVolume = options.unboundedMinVolume24h ?? config.GMGN_UNBOUNDED_MIN_VOLUME_24H;
  const categories = selectedCategories(options.unboundedTypes, UNBOUNDED_CATEGORIES);
  if (!categories.length) return { tokens: [], reliable: true };
  const args = ["market", "trenches", "--chain", chain, "--type", ...categories, ...(chain === config.GMGN_CHAIN ? ["--launchpad-platform", config.GMGN_LAUNCHPAD] : []), "--limit", String(options.unboundedLimit ?? config.GMGN_UNBOUNDED_LIMIT), "--max-bundler-rate", String(options.unboundedMaxBundlerRate ?? config.GMGN_UNBOUNDED_MAX_BUNDLER_RATE), "--max-rug-ratio", String(options.unboundedMaxRugRatio ?? config.GMGN_UNBOUNDED_MAX_RUG_RATIO), "--min-volume-24h", String(minVolume), "--raw"];
  const stdout = await runGmgn(args, options.apiKey);
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    throw new Error("GMGN CLI returned non-JSON output");
  }
  const candidates = recordsFromPayload(payload, categories).map((record) => normalizeUnboundedToken(record, chain, options.unboundedMaxTokenAgeHours)).filter((token): token is UnboundedDiscoveredToken => token !== null);
  const dexPaidChecks = chain === config.GMGN_CHAIN
    ? await mapSequentialWithDelay(candidates, config.GMGN_DEXSCREENER_REQUEST_DELAY_MS, (token) => isDexScreenerPaid(chain, token.address))
    : candidates.map(() => ({ paid: true, checked: true }));
  const tokens = candidates.filter((_, index) => dexPaidChecks[index].paid && dexPaidChecks[index].checked);
  const reliable = dexPaidChecks.every((check) => check.checked);
  return { tokens, reliable };
}
