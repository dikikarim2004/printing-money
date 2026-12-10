import { config } from "./config.js";
import { checkTokenSecurityForScan, isIncompleteSecurityResult, discoverBondingCurveTokens, discoverUnboundedTokens, distributeLaunchpadLimit, fetchAthMarketCap, gmgnCredentialScope, isGmgnCoolingDown, safeGmgnErrorMessage, sortGroupedTokensByVolume, sortTokensByVolumeDescending } from "./gmgn.js";
import { enrichSocial } from "./enrichment.js";
import type { SocialEnrichment } from "./enrichment.js";
import { ensureAllUserChainWallets, getUserFeedConfig, prisma, tokenUrl, getUnboundedVolumes, listUserFeedConfigs, saveToken, saveUnboundedToken, updateStoredAthMarketCap, updateStoredTokenSecurity } from "./repository.js";
import { bot, notifyNewToken, notifyNewUnboundedToken, setLatestScreeningProgress, setLatestScreeningReport, setLatestScreeningStatus } from "./telegram.js";
import { handleTokenForAutoTrade, startAutoTradeWorker } from "./autotrade.js";
import { discoverStonkTokens } from "./stonk.js";
import { attachSecurityResult } from "./security.js";
import { resolveGmgnApiKey } from "./gmgn-credentials.js";
import { getFeedFilterRejections } from "./feed-filters.js";
import type { GmgnRuntimeOptions } from "./gmgn.js";
import type { DiscoveredToken, UnboundedDiscoveredToken } from "./types.js";
import type { FeedCandidate, FeedStage } from "./feed-filters.js";
import type { ScreeningStatusEntry, ScreeningStatusProgress } from "./screening-status.js";

let polling = false;
type FeedConfigRow = Awaited<ReturnType<typeof listUserFeedConfigs>>[number];
type GmgnCredentialGroup = { apiKey?: string; feeds: FeedConfigRow[]; userIds: number[] };

let feedNotificationQueue: Promise<void> = Promise.resolve();

function queueFeedNotification(label: string, notify: () => Promise<void>): void {
  feedNotificationQueue = feedNotificationQueue
    .then(notify)
    .catch((error) => console.error(`${label} failed:`, error));
}

// --- ATH refresh: kept off the critical path of the scan ---
// The ATH lookup costs one rate-limited GMGN call per token. Instead of paying it for every candidate on every
// cycle (before notifying), jobs are queued here and flushed at the end of the scan, newest tokens first,
// at most SCREENING_MAX_ATH_PER_SCAN per cycle and at most once per SCREENING_ATH_REFRESH_MS per token.
type AthJob = { stage: FeedStage; chain: string; address: string; totalSupply?: number; apiKey?: string; isNew: boolean };
const athLastFetchedAt = new Map<string, number>();
const pendingAthJobs = new Map<string, AthJob>();
const ATH_STATE_MAX_ENTRIES = 5_000;
const ATH_STATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function queueAthRefresh(stage: FeedStage, chain: string, token: { address: string; totalSupply?: number }, apiKey: string | undefined, isNew: boolean): void {
  if (!token.totalSupply) return;
  const key = `${stage}:${chain}:${token.address}`;
  const lastFetchedAt = athLastFetchedAt.get(key) ?? 0;
  if (!isNew && Date.now() - lastFetchedAt < config.SCREENING_ATH_REFRESH_MS) return;
  pendingAthJobs.set(key, { stage, chain, address: token.address, totalSupply: token.totalSupply, apiKey, isNew });
}

async function flushAthJobs(): Promise<void> {
  const jobs = [...pendingAthJobs.values()]
    .sort((a, b) => Number(b.isNew) - Number(a.isNew))
    .slice(0, config.SCREENING_MAX_ATH_PER_SCAN);
  pendingAthJobs.clear();
  for (const job of jobs) {
    if (isGmgnCoolingDown(job.apiKey)) break;
    const athMarketCap = await fetchAthMarketCap(job.chain, job.address, job.totalSupply, job.apiKey);
    athLastFetchedAt.set(`${job.stage}:${job.chain}:${job.address}`, Date.now());
    if (athMarketCap === undefined) continue;
    try {
      await updateStoredAthMarketCap(job.address, job.chain, athMarketCap, job.stage);
    } catch (error) {
      console.error(`Could not update ${job.stage} token ATH for ${job.address}:`, error);
    }
  }
  if (athLastFetchedAt.size > ATH_STATE_MAX_ENTRIES) {
    const now = Date.now();
    for (const [key, fetchedAt] of athLastFetchedAt) {
      if (now - fetchedAt > ATH_STATE_MAX_AGE_MS) athLastFetchedAt.delete(key);
    }
  }
}

// Used only when SCREENING_PREFILTER=true: a candidate is worth the expensive GMGN security call only if at least one
// user in the credential group could accept it. A group without feed rows accepts everything (nothing to filter on).
function acceptedByAnyFeed(group: GmgnCredentialGroup, candidate: FeedCandidate, stage: FeedStage): boolean {
  return !group.feeds.length || group.feeds.some((feed) => getFeedFilterRejections(feed, candidate, stage).length === 0);
}

function createCredentialGroups(feeds: FeedConfigRow[], allowedChains: readonly string[]): GmgnCredentialGroup[] {
  const groups = new Map<string, GmgnCredentialGroup>();
  for (const feed of feeds) {
    if (!allowedChains.includes(feed.chain)) continue;
    try {
      const apiKey = resolveGmgnApiKey(feed.gmgnApiKeyEncrypted);
      const scope = gmgnCredentialScope(apiKey);
      const group = groups.get(scope) ?? { apiKey, feeds: [], userIds: [] };
      group.feeds.push(feed);
      group.userIds.push(Number(feed.telegramId));
      groups.set(scope, group);
    } catch (error) {
      const errorType = error instanceof Error ? error.name : "unknown error";
      console.error(`Could not decrypt GMGN API key for user ${feed.telegramId}; skipping this user's ${feed.chain} feed (${errorType})`);
    }
  }
  return [...groups.values()];
}

function runtimeOptions(group: GmgnCredentialGroup): GmgnRuntimeOptions {
  const feeds = group.feeds;
  const categories = (values: string[]) => [...new Set(values.flatMap((value) => value.split(",").map((category) => category.trim()).filter(Boolean)))].join(",");
  if (!feeds.length) return { chain: config.GMGN_CHAIN, apiKey: group.apiKey };
  return {
    chain: config.GMGN_CHAIN,
    apiKey: group.apiKey,
    completedTypes: categories(feeds.map((feed) => feed.completedTypes)),
    completedLimit: Math.max(...feeds.map((feed) => feed.completedLimit)),
    completedMaxBundlerRate: Math.max(...feeds.map((feed) => feed.completedMaxBundlerRate)),
    completedMaxBondingAgeHours: Math.max(...feeds.map((feed) => feed.completedMaxBondingAgeHours)),
    completedMaxTokenAgeHours: Math.max(...feeds.map((feed) => feed.completedMaxTokenAgeHours)),
    unboundedTypes: categories(feeds.map((feed) => feed.unboundedTypes)),
    unboundedLimit: Math.max(...feeds.map((feed) => feed.unboundedLimit)),
    unboundedMaxBundlerRate: Math.max(...feeds.map((feed) => feed.unboundedMaxBundlerRate)),
    unboundedMaxRugRatio: Math.max(...feeds.map((feed) => feed.unboundedMaxRugRatio)),
    unboundedMinVolume24h: Math.min(...feeds.map((feed) => feed.unboundedMinVolume24h)),
    unboundedMaxTokenAgeHours: Math.max(...feeds.map((feed) => feed.unboundedMaxTokenAgeHours))
  };
}

function configuredLaunchpads(): string[] {
  const seen = new Set<string>();
  return config.SOLANA_FEED_LAUNCHPADS.filter((launchpad) => {
    const key = launchpad.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isStonkLaunchpad(launchpad: string): boolean {
  return launchpad.toLowerCase() === "stonkfun";
}

async function scan(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    let feedConfigs: FeedConfigRow[] = [];
    const screeningStatusEntries = new Map<string, ScreeningStatusEntry>();
    let progress: ScreeningStatusProgress = {
      startedAt: new Date(),
      updatedAt: new Date(),
      phase: "loading-config",
      completedProcessed: 0,
      unboundedProcessed: 0,
      entries: []
    };
    const publishProgress = (updates: Partial<ScreeningStatusProgress> = {}): void => {
      progress = {
        ...progress,
        ...updates,
        updatedAt: new Date(),
        entries: [...screeningStatusEntries.values()]
      };
      setLatestScreeningProgress(progress);
    };
    publishProgress();
    const recordScreening = (
      stage: FeedStage,
      token: DiscoveredToken | UnboundedDiscoveredToken,
      outcome: ScreeningStatusEntry["outcome"],
      details: readonly string[] = [],
      extra: Partial<ScreeningStatusEntry> = {}
    ): void => {
      const entryWithoutFilterResults: ScreeningStatusEntry = {
        address: token.address,
        chain: token.chain,
        launchpad: token.launchpad,
        name: token.name,
        symbol: token.symbol,
        tokenCreatedAt: token.tokenCreatedAt,
        rawData: token.rawData,
        ...("bondingAt" in token ? { bondingAt: token.bondingAt } : {}),
        ...("progress" in token ? { progress: token.progress } : {}),
        volume24h: token.volume24h,
        marketCap: token.marketCap,
        rugRatio: token.rugRatio,
        stage,
        outcome,
        details,
        ...extra
      };
      const entry: ScreeningStatusEntry = {
        ...entryWithoutFilterResults,
        filterResultsByUser: Object.fromEntries(feedConfigs.map((feed) => [
          String(feed.telegramId),
          getFeedFilterRejections(feed, entryWithoutFilterResults, stage)
        ]))
      };
      const key = `${stage}:${token.chain ?? config.GMGN_CHAIN}:${token.address}`;
      screeningStatusEntries.delete(key);
      screeningStatusEntries.set(key, entry);
    };
    feedConfigs = await listUserFeedConfigs();
    const gmgnGroups = createCredentialGroups(feedConfigs, ["SOLANA", "STONK", "ROBINHOOD"]);
    const unboundedFeedRecipients = [...new Set(gmgnGroups.flatMap((group) => group.userIds))];
    const launchpads = configuredLaunchpads();
    const gmgnLaunchpads = launchpads.filter((launchpad) => !isStonkLaunchpad(launchpad));
    if (!gmgnGroups.length && !feedConfigs.length) gmgnGroups.push({ apiKey: config.GMGN_API_KEY, feeds: [], userIds: [] });
    const completedResults: Array<{ group: GmgnCredentialGroup; tokens: Array<DiscoveredToken & { chain: string }> }> = [];
    let cooldownDetected = false;
    publishProgress({ phase: "discovering-completed" });
    for (const group of gmgnGroups) {
      if (isGmgnCoolingDown(group.apiKey)) {
        cooldownDetected = true;
        continue;
      }
      const options = runtimeOptions(group);
      const totalLimit = Math.min(80, options.completedLimit ?? config.GMGN_COMPLETED_LIMIT);
      const launchpadLimits = distributeLaunchpadLimit(totalLimit, launchpads);
      const groupTokens = new Map<string, DiscoveredToken & { chain: string }>();
      for (const launchpad of gmgnLaunchpads) {
        const limit = launchpadLimits.get(launchpad) ?? 0;
        if (!limit || isGmgnCoolingDown(group.apiKey)) {
          if (isGmgnCoolingDown(group.apiKey)) cooldownDetected = true;
          continue;
        }
        try {
          const result = await discoverBondingCurveTokens({
            ...options,
            launchpadPlatform: launchpad,
            completedLimit: limit,
            completedResultLimit: limit
          });
          for (const token of result.tokens) groupTokens.set(token.address, { ...token, chain: options.chain ?? config.GMGN_CHAIN });
          console.log(`GMGN completed screening | credential=${gmgnCredentialScope(group.apiKey).slice(0, 12)} | launchpad=${launchpad} | candidates=${result.tokens.length}/${limit}`);
        } catch (error) {
          console.error(`GMGN completed screening failed | credential=${gmgnCredentialScope(group.apiKey).slice(0, 12)} | launchpad=${launchpad}: ${safeGmgnErrorMessage(error, group.apiKey)}`);
          if (isGmgnCoolingDown(group.apiKey)) cooldownDetected = true;
        }
      }
      if (groupTokens.size) completedResults.push({ group, tokens: sortTokensByVolumeDescending([...groupTokens.values()]) });
    }
    const completedStonkLaunchpad = launchpads.find(isStonkLaunchpad);
    if (completedStonkLaunchpad && gmgnGroups.length) {
      const stonkLimits = new Map(gmgnGroups.map((group) => [
        group,
        distributeLaunchpadLimit(
          Math.min(80, runtimeOptions(group).completedLimit ?? config.GMGN_COMPLETED_LIMIT),
          launchpads
        ).get(completedStonkLaunchpad) ?? 0
      ]));
      const maxStonkLimit = Math.max(...stonkLimits.values());
      if (maxStonkLimit > 0) {
        try {
          const candidates = sortTokensByVolumeDescending(await discoverStonkTokens()).slice(0, maxStonkLimit);
          for (const group of gmgnGroups) {
            const groupLimit = stonkLimits.get(group) ?? 0;
            if (!groupLimit) continue;
            const target = completedResults.find((result) => result.group === group);
            const groupTokens = new Map((target?.tokens ?? []).map((token) => [token.address, token]));
            for (const token of candidates.slice(0, groupLimit)) groupTokens.set(token.address, { ...token, chain: config.GMGN_CHAIN });
            const tokens = sortTokensByVolumeDescending([...groupTokens.values()]);
            if (target) target.tokens = tokens;
            else if (tokens.length) completedResults.push({ group, tokens });
            console.log(`Stonk completed screening | credential=${gmgnCredentialScope(group.apiKey).slice(0, 12)} | candidates=${Math.min(candidates.length, groupLimit)}/${groupLimit}`);
          }
        } catch (error) {
          console.error("Stonk completed feed failed:", error);
        }
      }
    }
    const uniqueCompletedTokens = new Map<string, DiscoveredToken & { chain: string }>();
    for (const result of completedResults) for (const token of result.tokens) uniqueCompletedTokens.set(`${token.chain}:${token.address}`, token);
    const preCompletionVolumes = await getUnboundedVolumes([...uniqueCompletedTokens.values()].map((token) => ({ address: token.address, chain: token.chain })));
    const completedCandidates = sortGroupedTokensByVolume(completedResults);
    publishProgress({
      phase: "processing-completed",
      completedTotal: completedCandidates.length
    });
    let completedNewCount = 0;
    let completedKnownCount = 0;
    const newlyCompletedTokens = new Set<string>();
    for (const { group, token } of completedCandidates) {
      try {
        const tokenChain = token.chain;
        const tokenKey = `${tokenChain}:${token.address}`;
        const preCompletionVolume = preCompletionVolumes.get(tokenKey);
        if (isGmgnCoolingDown(group.apiKey)) {
          cooldownDetected = true;
          recordScreening("completed", token, "incomplete", ["Pemeriksaan keamanan dilewati karena GMGN cooldown"]);
          continue;
        }
        // Optional (SCREENING_PREFILTER): run the free X-mention lookup and the user filters first, so tokens that no
        // user could accept never spend rate-limited GMGN security/ATH calls. If the mention lookup failed the
        // prefilter is skipped (never drop a token on missing data).
        let prefetchedSocial: SocialEnrichment | undefined;
        if (config.SCREENING_PREFILTER && group.feeds.length) {
          prefetchedSocial = await enrichSocial(token);
          if (!prefetchedSocial.mentionCheckFailed) {
            const candidate: FeedCandidate = { ...token, xMentionCount: prefetchedSocial.xMentionCount ?? null, jumlah_volume: preCompletionVolume ?? token.volume24h ?? null };
            if (!acceptedByAnyFeed(group, candidate, "completed")) {
              recordScreening("completed", token, "passed-screening", [], {
                xMentionCount: prefetchedSocial.xMentionCount ?? null,
                jumlah_volume: preCompletionVolume ?? token.volume24h ?? null
              });
              continue;
            }
          }
        }
        const security = await checkTokenSecurityForScan(tokenChain, token.address, group.apiKey);
        if (isGmgnCoolingDown(group.apiKey)) {
          cooldownDetected = true;
          recordScreening("completed", token, "incomplete", ["Pemeriksaan keamanan tidak dapat diselesaikan karena GMGN cooldown"]);
          continue;
        }
        if (isIncompleteSecurityResult(security)) {
          // A failed GMGN lookup is not a verdict: do not mark the token rejected or overwrite its stored security result.
          recordScreening("completed", token, "incomplete", ["Pemeriksaan keamanan GMGN gagal; akan dicoba lagi"]);
          continue;
        }
        if (!security.safe) {
          recordScreening("completed", token, "security-rejected", security.reasons);
          await updateStoredTokenSecurity(token.address, tokenChain, security, "completed");
          console.warn(`Token rejected by CA security | chain=${tokenChain} | address=${token.address} | ${security.reasons.join("; ")}`);
          continue;
        }
        const securedToken = { ...token, rawData: attachSecurityResult(token.rawData, security) };
        const social = prefetchedSocial ?? await enrichSocial(securedToken);
        const { isNew } = await saveToken(securedToken, social, preCompletionVolume);
        recordScreening("completed", token, "passed-screening", [], {
          xMentionCount: social.xMentionCount ?? null,
          jumlah_volume: preCompletionVolume ?? token.volume24h ?? null
        });
        if (isNew) newlyCompletedTokens.add(tokenKey);
        if (isNew) completedNewCount++;
        else completedKnownCount++;
        const shouldDispatch = newlyCompletedTokens.has(tokenKey);
        const recipientIds = group.userIds.length ? group.userIds : undefined;
        if (shouldDispatch) {
          await handleTokenForAutoTrade({ ...securedToken, xMentionCount: social.xMentionCount, jumlah_volume: preCompletionVolume ?? token.volume24h ?? null }, "completed", recipientIds);
        }
        // By default the notification no longer waits for the ATH lookup; ATH is refreshed after the scan.
        // SCREENING_NOTIFY_WAIT_FOR_ATH=true restores the previous "wait, then notify with ATH" behaviour for new tokens.
        let athMarketCap: number | undefined;
        if (shouldDispatch && config.SCREENING_NOTIFY_WAIT_FOR_ATH) {
          athMarketCap = await fetchAthMarketCap(tokenChain, token.address, token.totalSupply, group.apiKey);
          athLastFetchedAt.set(`completed:${tokenKey}`, Date.now());
          if (athMarketCap !== undefined) {
            try {
              await updateStoredAthMarketCap(token.address, tokenChain, athMarketCap, "completed");
            } catch (error) {
              console.error(`Could not update completed token ATH for ${token.address}:`, error);
            }
          }
        } else {
          queueAthRefresh("completed", tokenChain, token, group.apiKey, isNew);
        }
        if (shouldDispatch) {
          queueFeedNotification(`Completed feed notification for ${token.address}`, () =>
            notifyNewToken({ ...securedToken, pumpUrl: tokenUrl(tokenChain, token.address, token.launchpad), xMentionCount: social.xMentionCount ?? null, jumlah_volume: preCompletionVolume ?? token.volume24h ?? null, athMarketCap: athMarketCap ?? null }, recipientIds)
          );
        }
        console.log(`Completed token detected | source=${token.launchpad ?? "unknown"} | ${token.symbol ?? token.name ?? "Unknown token"} | ${token.address} | ${token.bondingAt.toISOString()}`);
      } catch (error) {
        recordScreening("completed", token, "incomplete", ["Gagal menyelesaikan pemeriksaan token"]);
        console.error(`Could not save ${token.address}:`, error);
      } finally {
        progress.completedProcessed++;
        publishProgress();
      }
    }
    console.log(`GMGN completed persistence | newly-discovered=${completedNewCount} | already-known=${completedKnownCount}`);
    console.log(`Scan complete: ${uniqueCompletedTokens.size} verified bonding-curve token(s)`);

    const unboundedResults: Array<{ group: GmgnCredentialGroup; tokens: Array<UnboundedDiscoveredToken & { chain: string }> }> = [];
    publishProgress({ phase: "discovering-unbounded" });
    for (const group of gmgnGroups) {
      if (isGmgnCoolingDown(group.apiKey)) {
        cooldownDetected = true;
        continue;
      }
      const options = runtimeOptions(group);
      const totalLimit = Math.min(80, options.unboundedLimit ?? config.GMGN_UNBOUNDED_LIMIT);
      const launchpadLimits = distributeLaunchpadLimit(totalLimit, gmgnLaunchpads);
      const groupTokens = new Map<string, UnboundedDiscoveredToken & { chain: string }>();
      for (const launchpad of gmgnLaunchpads) {
        const limit = launchpadLimits.get(launchpad) ?? 0;
        if (!limit || isGmgnCoolingDown(group.apiKey)) {
          if (isGmgnCoolingDown(group.apiKey)) cooldownDetected = true;
          continue;
        }
        try {
          const result = await discoverUnboundedTokens({
            ...options,
            launchpadPlatform: launchpad,
            unboundedLimit: limit,
            unboundedResultLimit: limit
          });
          for (const token of result.tokens) groupTokens.set(token.address, { ...token, chain: options.chain ?? config.GMGN_CHAIN });
          console.log(`GMGN unbounded screening | credential=${gmgnCredentialScope(group.apiKey).slice(0, 12)} | launchpad=${launchpad} | candidates=${result.tokens.length}/${limit}`);
        } catch (error) {
          console.error(`GMGN unbounded screening failed | credential=${gmgnCredentialScope(group.apiKey).slice(0, 12)} | launchpad=${launchpad}: ${safeGmgnErrorMessage(error, group.apiKey)}`);
          if (isGmgnCoolingDown(group.apiKey)) cooldownDetected = true;
        }
      }
      if (groupTokens.size) unboundedResults.push({ group, tokens: sortTokensByVolumeDescending([...groupTokens.values()]) });
    }
    const uniqueUnboundedTokens = new Map<string, UnboundedDiscoveredToken & { chain: string }>();
    for (const result of unboundedResults) for (const token of result.tokens) uniqueUnboundedTokens.set(`${token.chain}:${token.address}`, token);
    const unboundedCandidates = sortGroupedTokensByVolume(unboundedResults);
    publishProgress({
      phase: "processing-unbounded",
      unboundedTotal: unboundedCandidates.length
    });
    let unboundedNewCount = 0;
    let unboundedKnownCount = 0;
    const dispatchedUnboundedTokens = new Set<string>();
    for (const { group, token } of unboundedCandidates) {
      try {
        const tokenChain = token.chain;
        const tokenKey = `${tokenChain}:${token.address}`;
        if (isGmgnCoolingDown(group.apiKey)) {
          cooldownDetected = true;
          recordScreening("unbounded", token, "incomplete", ["Pemeriksaan keamanan dilewati karena GMGN cooldown"]);
          continue;
        }
        let prefetchedSocial: SocialEnrichment | undefined;
        if (config.SCREENING_PREFILTER && group.feeds.length) {
          prefetchedSocial = await enrichSocial(token);
          if (!prefetchedSocial.mentionCheckFailed) {
            const candidate: FeedCandidate = { ...token, xMentionCount: prefetchedSocial.xMentionCount ?? null, jumlah_volume: token.volume24h ?? null };
            if (!acceptedByAnyFeed(group, candidate, "unbounded")) {
              recordScreening("unbounded", token, "passed-screening", [], {
                xMentionCount: prefetchedSocial.xMentionCount ?? null,
                jumlah_volume: token.volume24h ?? null
              });
              continue;
            }
          }
        }
        const security = await checkTokenSecurityForScan(tokenChain, token.address, group.apiKey);
        if (isGmgnCoolingDown(group.apiKey)) {
          cooldownDetected = true;
          recordScreening("unbounded", token, "incomplete", ["Pemeriksaan keamanan tidak dapat diselesaikan karena GMGN cooldown"]);
          continue;
        }
        if (isIncompleteSecurityResult(security)) {
          // A failed GMGN lookup is not a verdict: do not mark the token rejected or overwrite its stored security result.
          recordScreening("unbounded", token, "incomplete", ["Pemeriksaan keamanan GMGN gagal; akan dicoba lagi"]);
          continue;
        }
        if (!security.safe) {
          recordScreening("unbounded", token, "security-rejected", security.reasons);
          await updateStoredTokenSecurity(token.address, tokenChain, security, "unbounded");
          console.warn(`Unbounded token rejected by CA security | chain=${tokenChain} | address=${token.address} | ${security.reasons.join("; ")}`);
          continue;
        }
        const securedToken = { ...token, rawData: attachSecurityResult(token.rawData, security) };
        const social = prefetchedSocial ?? await enrichSocial(securedToken);
        if (social.mentionCheckFailed) {
          recordScreening("unbounded", token, "incomplete", ["Pemeriksaan X mention tidak tersedia"]);
          continue;
        }
        const { isNew } = await saveUnboundedToken(securedToken, social);
        recordScreening("unbounded", token, "passed-screening", [], {
          xMentionCount: social.xMentionCount ?? null,
          jumlah_volume: token.volume24h ?? null
        });
        if (isNew) unboundedNewCount++;
        else unboundedKnownCount++;
        const shouldDispatch = isNew && !dispatchedUnboundedTokens.has(tokenKey);
        const recipientIds = unboundedFeedRecipients.length ? unboundedFeedRecipients : undefined;
        if (shouldDispatch) {
          dispatchedUnboundedTokens.add(tokenKey);
          console.log(`Good Unbounded Token detected by GMGN | ${token.symbol ?? token.name ?? "Unknown token"} | ${token.address} | progress=${token.progress}`);
          await handleTokenForAutoTrade({ ...securedToken, xMentionCount: social.xMentionCount, jumlah_volume: token.volume24h ?? null }, "unbounded", recipientIds);
        }
        let athMarketCap: number | undefined;
        if (shouldDispatch && config.SCREENING_NOTIFY_WAIT_FOR_ATH) {
          athMarketCap = await fetchAthMarketCap(tokenChain, token.address, token.totalSupply, group.apiKey);
          athLastFetchedAt.set(`unbounded:${tokenKey}`, Date.now());
          if (athMarketCap !== undefined) {
            try {
              await updateStoredAthMarketCap(token.address, tokenChain, athMarketCap, "unbounded");
            } catch (error) {
              console.error(`Could not update unbounded token ATH for ${token.address}:`, error);
            }
          }
        } else {
          queueAthRefresh("unbounded", tokenChain, token, group.apiKey, isNew);
        }
        if (shouldDispatch) {
          queueFeedNotification(`Unbounded feed notification for ${token.address}`, () =>
            notifyNewUnboundedToken({ ...securedToken, pumpUrl: tokenUrl(tokenChain, token.address, token.launchpad), xMentionCount: social.xMentionCount ?? null, jumlah_volume: token.volume24h ?? null, athMarketCap: athMarketCap ?? null, createdAt: new Date() }, recipientIds)
          );
        }
      } catch (error) {
        recordScreening("unbounded", token, "incomplete", ["Gagal menyelesaikan pemeriksaan token"]);
        console.error(`Could not save unbounded ${token.address}:`, error);
      } finally {
        progress.unboundedProcessed++;
        publishProgress();
      }
    }
    console.log(`GMGN unbounded persistence | newly-discovered=${unboundedNewCount} | already-known=${unboundedKnownCount}`);
    const completedAt = new Date();
    setLatestScreeningReport({
      completedAt,
      entries: [...screeningStatusEntries.values()],
      ...(cooldownDetected ? { warning: "Sebagian pemindaian dilewati karena GMGN sedang dalam masa cooldown." } : {})
    });
    // ATH refresh runs after the report is published so it never delays discovery, security checks or notifications.
    try {
      await flushAthJobs();
    } catch (error) {
      console.error("ATH refresh failed:", error);
    }
  } catch (error) {
    console.error("Scan failed:", error);
    const message = `Screening failed: ${error instanceof Error ? error.message : "unknown error"}`;
    setLatestScreeningStatus(message);
    console.error(message);
  } finally {
    polling = false;
  }
}

await prisma.$connect();
await ensureAllUserChainWallets();
await bot.api.setMyCommands([
  { command: "start", description: "Show the main menu" },
  { command: "menu", description: "Show the main menu" },
  { command: "status", description: "Show screening status" },
  { command: "latest", description: "Show latest tokens" },
  { command: "all", description: "Show all tokens" },
  { command: "unbounded", description: "Show unbounded feed" },
  { command: "topmentions", description: "Show top X mentions" },
  { command: "wallet", description: "Manage wallets" },
  { command: "wallets", description: "Manage wallets" },
  { command: "configsystem", description: "Configure your feed and chain" },
  { command: "configtrade", description: "Configure auto-trade" },
  { command: "tradepositions", description: "Show open trade positions" }
]);
await bot.api.setChatMenuButton({ menu_button: { type: "commands" } });
void bot.start({ onStart: () => console.log("Telegram bot started") }).catch((error) => {
  console.error("Telegram polling failed:", error);
  process.exit(1);
});
await scan();
setInterval(() => void scan(), config.POLL_INTERVAL_SECONDS * 1000);
startAutoTradeWorker();

const shutdown = async () => {
  await bot.stop();
  await prisma.$disconnect();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
