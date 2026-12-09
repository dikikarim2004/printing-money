import { config } from "./config.js";
import type { DiscoveredToken } from "./types.js";

type StonkTokenRecord = Record<string, unknown>;

function asRecord(value: unknown): StonkTokenRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as StonkTokenRecord
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeToken(record: StonkTokenRecord): DiscoveredToken | undefined {
  const address = typeof record.mint === "string" && record.mint.trim() ? record.mint.trim() : undefined;
  const createdAt = typeof record.createdAt === "string" ? new Date(record.createdAt) : undefined;
  const bondingAt = typeof record.graduatedAt === "string" ? new Date(record.graduatedAt) : undefined;
  const market = asRecord(record.market);
  const links = asRecord(record.links);
  const progress = finiteNumber(record.graduationProgress);
  if (
    !address
    || !createdAt
    || Number.isNaN(createdAt.valueOf())
    || !bondingAt
    || Number.isNaN(bondingAt.valueOf())
    || progress !== 1
    || record.status !== "graduated"
    || !market
  ) return undefined;

  return {
    address,
    chain: "sol",
    launchpad: "stonkfun",
    symbol: typeof record.symbol === "string" ? record.symbol : undefined,
    name: typeof record.name === "string" ? record.name : undefined,
    bondingAt,
    isOnCurve: true,
    websiteUrl: typeof links?.website === "string" ? links.website : undefined,
    volume24h: finiteNumber(market.volume24hUsd),
    marketCap: finiteNumber(market.marketCapUsd),
    tokenCreatedAt: createdAt,
    rawData: { ...record, _feedSource: "stonkfun" }
  };
}

export function normalizeStonkTokenForTest(record: StonkTokenRecord): DiscoveredToken | undefined {
  return normalizeToken(record);
}

export async function discoverStonkTokens(): Promise<DiscoveredToken[]> {
  const url = new URL(`${config.STONK_API_BASE_URL.replace(/\/$/, "")}/tokens`);
  url.search = new URLSearchParams({ sort: "newest", status: "graduated", page: "1", pageSize: "100" }).toString();
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(10000)
  });
  const body: unknown = await response.json();
  if (!response.ok) throw new Error(`Stonk token feed failed (${response.status})`);
  const root = asRecord(body);
  const data = asRecord(root?.data);
  if (!Array.isArray(data?.tokens)) throw new Error("Stonk token feed response is missing data.tokens");
  return data.tokens
    .map(asRecord)
    .filter((record): record is StonkTokenRecord => record !== undefined)
    .map(normalizeToken)
    .filter((token): token is DiscoveredToken => token !== undefined);
}