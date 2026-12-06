import { config } from "./config.js";
import { checkTokenSecurity, discoverBondingCurveTokens, discoverUnboundedTokens, fetchAthMarketCap, gmgnCredentialScope, isGmgnCoolingDown, safeGmgnErrorMessage } from "./gmgn.js";
import { enrichSocial } from "./enrichment.js";
import { ensureAllUserChainWallets, getUserFeedConfig, prisma, tokenUrl, getUnboundedVolumes, listUserFeedConfigs, saveToken, saveUnboundedToken, updateStoredTokenSecurity } from "./repository.js";
import { bot, notifyNewToken, notifyNewUnboundedToken, setLatestScreeningStatus } from "./telegram.js";
import { handleTokenForAutoTrade, startAutoTradeWorker } from "./autotrade.js";
import { discoverStonkTokens } from "./stonk.js";
import { attachSecurityResult } from "./security.js";
import { resolveGmgnApiKey } from "./gmgn-credentials.js";
import type { GmgnRuntimeOptions } from "./gmgn.js";
import type { DiscoveredToken, UnboundedDiscoveredToken } from "./types.js";

let polling = false;
type FeedConfigRow = Awaited<ReturnType<typeof listUserFeedConfigs>>[number];
type GmgnCredentialGroup = { apiKey?: string; feeds: FeedConfigRow[]; userIds: number[] };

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

function setGmgnCooldownStatus(): void {
  setLatestScreeningStatus("Some GMGN API keys are in rate-limit cooldown; feeds using other keys continue.");
}

async function scan(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const feedConfigs = await listUserFeedConfigs();
    const gmgnGroups = createCredentialGroups(feedConfigs, ["SOLANA"]);
    if (!gmgnGroups.length && !feedConfigs.length) gmgnGroups.push({ apiKey: config.GMGN_API_KEY, feeds: [], userIds: [] });
    const completedResults: Array<{ group: GmgnCredentialGroup; tokens: Array<DiscoveredToken & { chain: string }> }> = [];
    let cooldownDetected = false;
    for (const group of gmgnGroups) {
      if (isGmgnCoolingDown(group.apiKey)) {
        cooldownDetected = true;
        continue;
      }
      const options = runtimeOptions(group);
      try {
        const result = await discoverBondingCurveTokens(options);
        completedResults.push({ group, tokens: result.tokens.map((token) => ({ ...token, chain: options.chain ?? config.GMGN_CHAIN })) });
        console.log(`GMGN completed screening | credential=${gmgnCredentialScope(group.apiKey).slice(0, 12)} | candidates=${result.tokens.length}`);
      } catch (error) {
        console.error(`GMGN completed screening failed | credential=${gmgnCredentialScope(group.apiKey).slice(0, 12)}: ${safeGmgnErrorMessage(error, group.apiKey)}`);
        if (isGmgnCoolingDown(group.apiKey)) cooldownDetected = true;
      }
    }
    const uniqueCompletedTokens = new Map<string, DiscoveredToken & { chain: string }>();
    for (const result of completedResults) for (const token of result.tokens) uniqueCompletedTokens.set(`${token.chain}:${token.address}`, token);
    const status = `Screening complete | ${new Date().toISOString()} | ${uniqueCompletedTokens.size} GMGN-verified bonding-curve token(s)`;
    setLatestScreeningStatus(status);
    console.log(status);
    const preCompletionVolumes = await getUnboundedVolumes([...uniqueCompletedTokens.values()].map((token) => ({ address: token.address, chain: token.chain })));
    let completedNewCount = 0;
    let completedKnownCount = 0;
    const newlyCompletedTokens = new Set<string>();
    for (const { group, tokens } of completedResults) {
      for (const token of tokens) {
        try {
          const tokenChain = token.chain;
          const security = await checkTokenSecurity(tokenChain, token.address, false, group.apiKey);
          if (isGmgnCoolingDown(group.apiKey)) {
            cooldownDetected = true;
            break;
          }
          if (!security.safe) {
            await updateStoredTokenSecurity(token.address, tokenChain, security, "completed");
            console.warn(`Token rejected by CA security | chain=${tokenChain} | address=${token.address} | ${security.reasons.join("; ")}`);
            continue;
          }
          const securedToken = { ...token, rawData: attachSecurityResult(token.rawData, security) };
          const social = await enrichSocial(securedToken);
          const preCompletionVolume = preCompletionVolumes.get(`${tokenChain}:${token.address}`);
          const athMarketCap = await fetchAthMarketCap(tokenChain, token.address, token.totalSupply, group.apiKey);
          const { isNew } = await saveToken(securedToken, social, preCompletionVolume, athMarketCap);
          const tokenKey = `${tokenChain}:${token.address}`;
          if (isNew) newlyCompletedTokens.add(tokenKey);
          if (isNew) completedNewCount++;
          else completedKnownCount++;
          if (newlyCompletedTokens.has(tokenKey)) {
            const recipientIds = group.userIds.length ? group.userIds : undefined;
            await handleTokenForAutoTrade({ ...securedToken, xMentionCount: social.xMentionCount, jumlah_volume: preCompletionVolume ?? token.volume24h ?? null }, "completed", recipientIds);
            await notifyNewToken({ ...securedToken, pumpUrl: tokenUrl(tokenChain, token.address), xMentionCount: social.xMentionCount ?? null, jumlah_volume: preCompletionVolume ?? token.volume24h ?? null, athMarketCap: athMarketCap ?? null }, recipientIds);
          }
          console.log(`Bonding curve detected by GMGN | ${token.symbol ?? token.name ?? "Unknown token"} | ${token.address} | ${token.bondingAt.toISOString()} | is_on_curve=${String(token.isOnCurve)}`);
        } catch (error) {
          console.error(`Could not save ${token.address}:`, error);
        }
      }
    }
    console.log(`GMGN completed persistence | newly-discovered=${completedNewCount} | already-known=${completedKnownCount}`);
    console.log(`Scan complete: ${uniqueCompletedTokens.size} verified bonding-curve token(s)`);

    const unboundedResults: Array<{ group: GmgnCredentialGroup; tokens: Array<UnboundedDiscoveredToken & { chain: string }> }> = [];
    for (const group of gmgnGroups) {
      if (isGmgnCoolingDown(group.apiKey)) {
        cooldownDetected = true;
        continue;
      }
      const options = runtimeOptions(group);
      try {
        const result = await discoverUnboundedTokens(options);
        unboundedResults.push({ group, tokens: result.tokens.map((token) => ({ ...token, chain: options.chain ?? config.GMGN_CHAIN })) });
        console.log(`GMGN unbounded screening | credential=${gmgnCredentialScope(group.apiKey).slice(0, 12)} | candidates=${result.tokens.length}`);
      } catch (error) {
        console.error(`GMGN unbounded screening failed | credential=${gmgnCredentialScope(group.apiKey).slice(0, 12)}: ${safeGmgnErrorMessage(error, group.apiKey)}`);
        if (isGmgnCoolingDown(group.apiKey)) cooldownDetected = true;
      }
    }
    const uniqueUnboundedTokens = new Map<string, UnboundedDiscoveredToken & { chain: string }>();
    for (const result of unboundedResults) for (const token of result.tokens) uniqueUnboundedTokens.set(`${token.chain}:${token.address}`, token);
    let unboundedNewCount = 0;
    let unboundedKnownCount = 0;
    const newlyUnboundedTokens = new Set<string>();
    for (const { group, tokens } of unboundedResults) {
      for (const token of tokens) {
        try {
          const tokenChain = token.chain;
          const security = await checkTokenSecurity(tokenChain, token.address, false, group.apiKey);
          if (isGmgnCoolingDown(group.apiKey)) {
            cooldownDetected = true;
            break;
          }
          if (!security.safe) {
            await updateStoredTokenSecurity(token.address, tokenChain, security, "unbounded");
            console.warn(`Unbounded token rejected by CA security | chain=${tokenChain} | address=${token.address} | ${security.reasons.join("; ")}`);
            continue;
          }
          const securedToken = { ...token, rawData: attachSecurityResult(token.rawData, security) };
          const social = await enrichSocial(securedToken);
          if (social.mentionCheckFailed) continue;
          const athMarketCap = await fetchAthMarketCap(tokenChain, token.address, token.totalSupply, group.apiKey);
          const { isNew } = await saveUnboundedToken(securedToken, social, athMarketCap);
          const tokenKey = `${tokenChain}:${token.address}`;
          if (isNew) newlyUnboundedTokens.add(tokenKey);
          const recipientIds = group.userIds.length ? group.userIds : undefined;
          if (isNew) unboundedNewCount++;
          else unboundedKnownCount++;
          if (newlyUnboundedTokens.has(tokenKey)) {
            await handleTokenForAutoTrade({ ...securedToken, xMentionCount: social.xMentionCount, jumlah_volume: token.volume24h ?? null }, "unbounded", recipientIds);
            console.log(`Good Unbounded Token detected by GMGN | ${token.symbol ?? token.name ?? "Unknown token"} | ${token.address} | progress=${token.progress}`);
            await notifyNewUnboundedToken({ ...securedToken, pumpUrl: tokenUrl(tokenChain, token.address), xMentionCount: social.xMentionCount ?? null, jumlah_volume: token.volume24h ?? null, athMarketCap: athMarketCap ?? null, createdAt: new Date() }, recipientIds);
          }
        } catch (error) {
          console.error(`Could not save unbounded ${token.address}:`, error);
        }
      }
    }
    console.log(`GMGN unbounded persistence | newly-discovered=${unboundedNewCount} | already-known=${unboundedKnownCount}`);
    const stonkGroups = createCredentialGroups(feedConfigs, ["STONK", "ROBINHOOD"]);
    if (stonkGroups.length) {
      try {
        const stonkTokens = await discoverStonkTokens();
        let stonkRejectedCount = 0;
        const stonkRejectedReasons = new Map<string, number>();
        for (const group of stonkGroups) {
          for (const token of stonkTokens) {
            try {
              if (isGmgnCoolingDown(group.apiKey)) {
                cooldownDetected = true;
                break;
              }
              const security = await checkTokenSecurity("sol", token.address, false, group.apiKey);
              if (isGmgnCoolingDown(group.apiKey)) {
                cooldownDetected = true;
                break;
              }
              if (!security.safe) {
                stonkRejectedCount += 1;
                for (const reason of security.reasons) stonkRejectedReasons.set(reason, (stonkRejectedReasons.get(reason) ?? 0) + 1);
                await updateStoredTokenSecurity(token.address, "sol", security, "unbounded");
                await updateStoredTokenSecurity(token.address, "stonk", security, "unbounded");
                continue;
              }
              const securedToken = { ...token, rawData: attachSecurityResult(token.rawData, security) };
              const social = await enrichSocial(securedToken);
              if (social.mentionCheckFailed) continue;
              const { isNew } = await saveUnboundedToken(securedToken, social);
              const tokenKey = `stonk:${token.address}`;
              if (isNew) newlyUnboundedTokens.add(tokenKey);
              const recipientIds = group.userIds;
              if (newlyUnboundedTokens.has(tokenKey)) {
                await handleTokenForAutoTrade({ ...securedToken, xMentionCount: social.xMentionCount, jumlah_volume: token.volume24h ?? null }, "unbounded", recipientIds);
                await notifyNewUnboundedToken({ ...securedToken, pumpUrl: tokenUrl("sol", token.address, "stonkfun"), xMentionCount: social.xMentionCount ?? null, jumlah_volume: token.volume24h ?? null, athMarketCap: null, createdAt: new Date() }, recipientIds);
              }
            } catch (error) {
              console.error(`Could not process Stonk token ${token.address}:`, error);
            }
          }
        }
        const reasons = [...stonkRejectedReasons.entries()].map(([reason, count]) => `${reason}=${count}`).join(", ");
        console.log(`Stonk CA screening | candidates=${stonkTokens.length} | rejected=${stonkRejectedCount}${reasons ? ` | reasons: ${reasons}` : ""}`);
      } catch (error) {
        console.error("Stonk token feed failed:", error);
      }
    }
    if (cooldownDetected) setGmgnCooldownStatus();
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
