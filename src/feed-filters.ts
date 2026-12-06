import { config } from "./config.js";

export type FeedFilterSettings = {
  chain: string;
  completedTypes: string;
  completedLimit: number;
  completedMaxBundlerRate: number;
  completedMaxBondingAgeHours: number;
  completedMinTokenAgeHours: number;
  completedMaxTokenAgeHours: number;
  completedMinXMentions: number;
  completedMaxXMentions: number;
  completedMinMarketCap: number;
  completedMaxMarketCap: number;
  completedMinVolume24h: number;
  completedMinHolderCount: number;
  unboundedTypes: string;
  unboundedLimit: number;
  unboundedMaxBundlerRate: number;
  unboundedMaxRugRatio: number;
  unboundedMinVolume24h: number;
  unboundedMinTokenAgeHours: number;
  unboundedMaxTokenAgeHours: number;
  unboundedMinXMentions: number;
  unboundedMaxXMentions: number;
  unboundedMinMarketCap: number;
  unboundedMaxMarketCap: number;
  unboundedMinBondingCurveProgressPercent: number;
  unboundedMinHolderCount: number;
};

export type FeedCandidate = {
  chain?: string;
  launchpad?: string;
  bondingAt?: Date;
  tokenCreatedAt: Date;
  xMentionCount?: number | null;
  volume24h?: number;
  jumlah_volume?: number | null;
  marketCap?: number | null;
  progress?: number;
  rugRatio?: number;
  rawData: unknown;
};

export type FeedStage = "completed" | "unbounded";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function withinConfiguredAge(date: Date, maxHours: number): boolean {
  const ageMs = Date.now() - date.getTime();
  return ageMs >= 0 && ageMs <= maxHours * 60 * 60 * 1000;
}

function meetsMinimumAge(date: Date, minHours: number): boolean {
  const ageMs = Date.now() - date.getTime();
  return ageMs >= 0 && ageMs >= minHours * 60 * 60 * 1000;
}

function matchesGmgnTypes(rawData: unknown, configuredTypes: string): boolean {
  const discoveredTypes = record(rawData)?._gmgnCategories;
  if (!Array.isArray(discoveredTypes)) return true;
  const types = new Set(configuredTypes.split(",").map((type) => type.trim()).filter(Boolean));
  return discoveredTypes.some((type) => typeof type === "string" && types.has(type));
}

function gmgnBundlerRate(rawData: unknown): number | undefined {
  const value = record(rawData)?.bundler_trader_amount_rate;
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function gmgnHolderCount(rawData: unknown): number | undefined {
  const value = record(rawData)?.holder_count;
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function meetsMinimumMarketCap(marketCap: number | null | undefined, minimum: number): boolean {
  return minimum <= 0 || (marketCap !== null && marketCap !== undefined && Number.isFinite(marketCap) && marketCap >= minimum);
}

function meetsMaximumMarketCap(marketCap: number | null | undefined, maximum: number): boolean {
  return maximum <= 0 || (marketCap !== null && marketCap !== undefined && Number.isFinite(marketCap) && marketCap <= maximum);
}

function meetsMinimumHolderCount(rawData: unknown, minimum: number): boolean {
  const holderCount = gmgnHolderCount(rawData);
  return minimum <= 0 || (holderCount !== undefined && holderCount >= minimum);
}

function meetsMinimumBondingCurveProgress(progress: number | undefined, minimumPercent: number): boolean {
  return minimumPercent <= 0 || (progress !== undefined && Number.isFinite(progress) && progress * 100 >= minimumPercent);
}

export function getFeedFilterRejections(feed: FeedFilterSettings, token: FeedCandidate, stage: FeedStage): string[] {
  const reasons: string[] = [];
  const isStonk = token.launchpad === "stonkfun" || token.chain === "stonk";
  const feedWantsStonk = feed.chain === "STONK" || feed.chain === "ROBINHOOD";
  if (isStonk !== feedWantsStonk) return ["source"];
  if (feedWantsStonk) {
    const minTokenAge = stage === "completed" ? feed.completedMinTokenAgeHours : feed.unboundedMinTokenAgeHours;
    const minHolderCount = stage === "completed" ? feed.completedMinHolderCount : feed.unboundedMinHolderCount;
    if (!meetsMinimumAge(token.tokenCreatedAt, minTokenAge)) reasons.push("minimum token age");
    if (!meetsMinimumHolderCount(token.rawData, minHolderCount)) reasons.push("minimum holder count");
    if (stage === "unbounded" && !meetsMinimumBondingCurveProgress(token.progress, feed.unboundedMinBondingCurveProgressPercent)) {
      reasons.push("minimum bonding-curve progress");
    }
    return reasons;
  }
  if ((token.chain ?? config.GMGN_CHAIN) !== config.GMGN_CHAIN) return ["source"];

  const bundlerRate = gmgnBundlerRate(token.rawData);
  if (stage === "completed") {
    if (!matchesGmgnTypes(token.rawData, feed.completedTypes)) reasons.push("GMGN category");
    if ((token.xMentionCount ?? 0) < feed.completedMinXMentions) reasons.push("minimum X mentions");
    if ((token.xMentionCount ?? 0) > feed.completedMaxXMentions) reasons.push("maximum X mentions");
    if (token.bondingAt === undefined || !withinConfiguredAge(token.bondingAt, feed.completedMaxBondingAgeHours)) reasons.push("maximum bonding age");
    if (!meetsMinimumAge(token.tokenCreatedAt, feed.completedMinTokenAgeHours)) reasons.push("minimum token age");
    if (!withinConfiguredAge(token.tokenCreatedAt, feed.completedMaxTokenAgeHours)) reasons.push("maximum token age");
    if (!meetsMinimumMarketCap(token.marketCap, feed.completedMinMarketCap)) reasons.push("minimum market cap");
    if (!meetsMaximumMarketCap(token.marketCap, feed.completedMaxMarketCap)) reasons.push("maximum market cap");
    const volume = token.jumlah_volume ?? token.volume24h ?? 0;
    if (volume < feed.completedMinVolume24h) reasons.push("minimum 24h volume");
    if (!meetsMinimumHolderCount(token.rawData, feed.completedMinHolderCount)) reasons.push("minimum holder count");
    if (bundlerRate !== undefined && bundlerRate > feed.completedMaxBundlerRate) reasons.push("maximum bundler rate");
    return reasons;
  }

  const volume = token.jumlah_volume ?? token.volume24h ?? 0;
  if (!matchesGmgnTypes(token.rawData, feed.unboundedTypes)) reasons.push("GMGN category");
  if ((token.xMentionCount ?? 0) < feed.unboundedMinXMentions) reasons.push("minimum X mentions");
  if ((token.xMentionCount ?? 0) > feed.unboundedMaxXMentions) reasons.push("maximum X mentions");
  if (volume < feed.unboundedMinVolume24h) reasons.push("minimum 24h volume");
  if (!meetsMinimumMarketCap(token.marketCap, feed.unboundedMinMarketCap)) reasons.push("minimum market cap");
  if (!meetsMaximumMarketCap(token.marketCap, feed.unboundedMaxMarketCap)) reasons.push("maximum market cap");
  if (!meetsMinimumBondingCurveProgress(token.progress, feed.unboundedMinBondingCurveProgressPercent)) reasons.push("minimum bonding-curve progress");
  if (!meetsMinimumHolderCount(token.rawData, feed.unboundedMinHolderCount)) reasons.push("minimum holder count");
  if (!meetsMinimumAge(token.tokenCreatedAt, feed.unboundedMinTokenAgeHours)) reasons.push("minimum token age");
  if (!withinConfiguredAge(token.tokenCreatedAt, feed.unboundedMaxTokenAgeHours)) reasons.push("maximum token age");
  if (token.rugRatio !== undefined && token.rugRatio > feed.unboundedMaxRugRatio) reasons.push("maximum rug ratio");
  if (bundlerRate !== undefined && bundlerRate > feed.unboundedMaxBundlerRate) reasons.push("maximum bundler rate");
  return reasons;
}

export function passesFeedFilters(feed: FeedFilterSettings, token: FeedCandidate, stage: FeedStage): boolean {
  return getFeedFilterRejections(feed, token, stage).length === 0;
}

export type FeedFilterDiagnostic = {
  name: string;
  actual: string;
  requirement: string;
  status: "pass" | "fail" | "not-evaluated" | "info";
};

export function getFeedFilterDiagnostics(
  feed: FeedFilterSettings,
  token: FeedCandidate,
  stage: FeedStage,
  now = new Date()
): FeedFilterDiagnostic[] {
  const rejections = getFeedFilterRejections(feed, token, stage);
  const sourceMismatch = rejections.includes("source");
  const isStonk = token.launchpad === "stonkfun" || token.chain === "stonk";
  const feedWantsStonk = feed.chain === "STONK" || feed.chain === "ROBINHOOD";
  const data = record(token.rawData);
  const categories = data?._gmgnCategories;
  const categoryValue = Array.isArray(categories)
    ? categories.filter((value): value is string => typeof value === "string").join(", ") || "none"
    : "not reported (accepted)";
  const ageHours = (date: Date | undefined): string => {
    if (!date) return "not available";
    const hours = (now.getTime() - date.getTime()) / (60 * 60 * 1000);
    return hours < 0 ? "future timestamp" : `${hours.toFixed(2)}h`;
  };
  const displayNumber = (value: number | null | undefined, suffix = ""): string =>
    value === null || value === undefined || !Number.isFinite(value)
      ? "not reported"
      : `${value.toLocaleString("en-US", { maximumFractionDigits: 2 })}${suffix}`;
  const rows: Array<{ name: string; actual: string; requirement: string; reason?: string }> = [];
  const sourceName = isStonk ? "STONK" : "SOLANA";
  const selectedSource = feedWantsStonk ? "STONK" : "SOLANA";
  rows.push({
    name: "Feed source",
    actual: `${sourceName} (chain ${token.chain ?? config.GMGN_CHAIN})`,
    requirement: selectedSource,
    reason: "source"
  });

  if (feedWantsStonk) {
    const minTokenAge = stage === "completed" ? feed.completedMinTokenAgeHours : feed.unboundedMinTokenAgeHours;
    const minHolderCount = stage === "completed" ? feed.completedMinHolderCount : feed.unboundedMinHolderCount;
    const holderCount = gmgnHolderCount(token.rawData);
    rows.push(
      { name: "Minimum token age", actual: ageHours(token.tokenCreatedAt), requirement: `>= ${displayNumber(minTokenAge, "h")}`, reason: "minimum token age" },
      { name: "Minimum holders", actual: holderCount === undefined ? "not reported" : String(holderCount), requirement: `>= ${minHolderCount}`, reason: "minimum holder count" }
    );
    if (stage === "unbounded") {
      rows.push({
        name: "Minimum bonding progress",
        actual: displayNumber(token.progress === undefined ? undefined : token.progress * 100, "%"),
        requirement: `>= ${displayNumber(feed.unboundedMinBondingCurveProgressPercent, "%")}`,
        reason: "minimum bonding-curve progress"
      });
    }
  } else if (stage === "completed") {
    const bundlerRate = gmgnBundlerRate(token.rawData);
    const holderCount = gmgnHolderCount(token.rawData);
    rows.push(
      { name: "GMGN category", actual: categoryValue, requirement: feed.completedTypes, reason: "GMGN category" },
      { name: "Candidate limit", actual: String(feed.completedLimit), requirement: "discovery cap; not a per-token check" },
      { name: "Maximum bundler rate", actual: bundlerRate === undefined ? "not reported (accepted)" : displayNumber(bundlerRate * 100, "%"), requirement: `<= ${displayNumber(feed.completedMaxBundlerRate * 100, "%")}`, reason: "maximum bundler rate" },
      { name: "Maximum bonding age", actual: ageHours(token.bondingAt), requirement: `<= ${displayNumber(feed.completedMaxBondingAgeHours, "h")}`, reason: "maximum bonding age" },
      { name: "Minimum token age", actual: ageHours(token.tokenCreatedAt), requirement: `>= ${displayNumber(feed.completedMinTokenAgeHours, "h")}`, reason: "minimum token age" },
      { name: "Maximum token age", actual: ageHours(token.tokenCreatedAt), requirement: `<= ${displayNumber(feed.completedMaxTokenAgeHours, "h")}`, reason: "maximum token age" },
      { name: "Minimum X mentions", actual: String(token.xMentionCount ?? 0), requirement: `>= ${feed.completedMinXMentions}`, reason: "minimum X mentions" },
      { name: "Maximum X mentions", actual: String(token.xMentionCount ?? 0), requirement: `<= ${feed.completedMaxXMentions}`, reason: "maximum X mentions" },
      { name: "Minimum market cap", actual: displayNumber(token.marketCap, " USD"), requirement: `>= ${displayNumber(feed.completedMinMarketCap, " USD")}`, reason: "minimum market cap" },
      { name: "Maximum market cap", actual: displayNumber(token.marketCap, " USD"), requirement: feed.completedMaxMarketCap > 0 ? `<= ${displayNumber(feed.completedMaxMarketCap, " USD")}` : "disabled (0)", reason: "maximum market cap" },
      { name: "Minimum 24h volume", actual: displayNumber(token.jumlah_volume ?? token.volume24h, " USD"), requirement: `>= ${displayNumber(feed.completedMinVolume24h, " USD")}`, reason: "minimum 24h volume" },
      { name: "Minimum holders", actual: holderCount === undefined ? "not reported" : String(holderCount), requirement: `>= ${feed.completedMinHolderCount}`, reason: "minimum holder count" }
    );
  } else {
    const bundlerRate = gmgnBundlerRate(token.rawData);
    const volume = token.jumlah_volume ?? token.volume24h ?? 0;
    rows.push(
      { name: "GMGN category", actual: categoryValue, requirement: feed.unboundedTypes, reason: "GMGN category" },
      { name: "Candidate limit", actual: String(feed.unboundedLimit), requirement: "discovery cap; not a per-token check" },
      { name: "Maximum bundler rate", actual: bundlerRate === undefined ? "not reported (accepted)" : displayNumber(bundlerRate * 100, "%"), requirement: `<= ${displayNumber(feed.unboundedMaxBundlerRate * 100, "%")}`, reason: "maximum bundler rate" },
      { name: "Maximum rug ratio", actual: token.rugRatio === undefined ? "not reported (accepted)" : displayNumber(token.rugRatio * 100, "%"), requirement: `<= ${displayNumber(feed.unboundedMaxRugRatio * 100, "%")}`, reason: "maximum rug ratio" },
      { name: "Minimum 24h volume", actual: displayNumber(volume, " USD"), requirement: `>= ${displayNumber(feed.unboundedMinVolume24h, " USD")}`, reason: "minimum 24h volume" },
      { name: "Minimum token age", actual: ageHours(token.tokenCreatedAt), requirement: `>= ${displayNumber(feed.unboundedMinTokenAgeHours, "h")}`, reason: "minimum token age" },
      { name: "Maximum token age", actual: ageHours(token.tokenCreatedAt), requirement: `<= ${displayNumber(feed.unboundedMaxTokenAgeHours, "h")}`, reason: "maximum token age" },
      { name: "Minimum X mentions", actual: String(token.xMentionCount ?? 0), requirement: `>= ${feed.unboundedMinXMentions}`, reason: "minimum X mentions" },
      { name: "Maximum X mentions", actual: String(token.xMentionCount ?? 0), requirement: `<= ${feed.unboundedMaxXMentions}`, reason: "maximum X mentions" },
      { name: "Minimum market cap", actual: displayNumber(token.marketCap, " USD"), requirement: `>= ${displayNumber(feed.unboundedMinMarketCap, " USD")}`, reason: "minimum market cap" },
      { name: "Maximum market cap", actual: displayNumber(token.marketCap, " USD"), requirement: feed.unboundedMaxMarketCap > 0 ? `<= ${displayNumber(feed.unboundedMaxMarketCap, " USD")}` : "disabled (0)", reason: "maximum market cap" },
      { name: "Minimum bonding progress", actual: displayNumber(token.progress === undefined ? undefined : token.progress * 100, "%"), requirement: `>= ${displayNumber(feed.unboundedMinBondingCurveProgressPercent, "%")}`, reason: "minimum bonding-curve progress" },
      { name: "Minimum holders", actual: gmgnHolderCount(token.rawData) === undefined ? "not reported" : String(gmgnHolderCount(token.rawData)), requirement: `>= ${feed.unboundedMinHolderCount}`, reason: "minimum holder count" }
    );
  }

  return rows.map(({ name, actual, requirement, reason }) => ({
    name,
    actual,
    requirement,
    status: reason === undefined
      ? "info"
      : reason === "source"
        ? sourceMismatch ? "fail" : "pass"
        : sourceMismatch
          ? "not-evaluated"
          : rejections.includes(reason) ? "fail" : "pass"
  }));
}

