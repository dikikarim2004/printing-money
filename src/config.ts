import { z } from "zod";

const envBoolean = (defaultValue: boolean) => z.preprocess((value) => {
  if (value === undefined) return defaultValue;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return value;
}, z.boolean());

const schema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  DATABASE_URL: z.string().min(1),
  POLL_INTERVAL_SECONDS: z.coerce.number().int().min(5).default(5),
  GMGN_CLI_BIN: z.string().default("gmgn-cli"),
  STONK_API_BASE_URL: z.string().url().default("https://stonkfun.xyz/api/public/v1"),
  SOLANA_FEED_LAUNCHPADS: z.preprocess(
    (value) => value === undefined
      ? ["Pump.fun", "StonkFun"]
      : typeof value === "string"
        ? value.split(",").map((platform) => platform.trim()).filter(Boolean)
        : value,
    z.array(z.string().min(1)).min(1)
  ),
  GMGN_API_KEY: z.string().optional(),
  GMGN_REQUEST_DELAY_MS: z.coerce.number().int().min(1000).default(10_000),
  GMGN_RATE_LIMIT_COOLDOWN_MS: z.coerce.number().int().min(1000).default(5 * 60 * 1000),
  GMGN_CHAIN: z.string().default("sol"),
  ROBINHOOD_GMGN_CHAIN: z.string().default("robinhood"),
  GMGN_COMPLETED_TYPES: z.string().default("completed"),
  GMGN_COMPLETED_LIMIT: z.coerce.number().int().positive().default(80),
  GMGN_COMPLETED_MAX_BUNDLER_RATE: z.coerce.number().min(0).max(1).default(0.2),
  GMGN_COMPLETED_MAX_BONDING_AGE_HOURS: z.coerce.number().positive().default(24),
  GMGN_COMPLETED_MAX_TOKEN_AGE_HOURS: z.coerce.number().positive().default(1),
  GMGN_COMPLETED_MIN_X_MENTIONS: z.coerce.number().int().nonnegative().default(1),
  GMGN_UNBOUNDED_TYPES: z.string().default("new_creation,near_completion"),
  GMGN_UNBOUNDED_LIMIT: z.coerce.number().int().positive().default(80),
  GMGN_UNBOUNDED_MAX_BUNDLER_RATE: z.coerce.number().min(0).max(1).default(0.2),
  GMGN_UNBOUNDED_MAX_RUG_RATIO: z.coerce.number().min(0).max(1).default(0.3),
  GMGN_UNBOUNDED_MIN_VOLUME_24H: z.coerce.number().nonnegative().default(50000),
  GMGN_UNBOUNDED_MAX_TOKEN_AGE_HOURS: z.coerce.number().positive().default(1),
  GMGN_UNBOUNDED_MIN_X_MENTIONS: z.coerce.number().int().nonnegative().default(1),
  GMGN_DEXSCREENER_REQUEST_DELAY_MS: z.coerce.number().int().nonnegative().default(1100),
  // --- Screening speed-up settings (defaults keep the previous spacing behaviour) ---
  // Lower bound for the gap between GMGN CLI calls. The effective gap is max(this, GMGN_REQUEST_DELAY_MS),
  // so lower BOTH values together (e.g. 3000) to speed up. Defaults keep the previous fixed 10 s.
  GMGN_REQUEST_DELAY_FLOOR_MS: z.coerce.number().int().min(1000).default(10_000),
  // How long a completed GMGN security verdict is reused by the scan loop (does not affect manual/auto-buy checks).
  GMGN_SCAN_SAFE_CACHE_TTL_MS: z.coerce.number().int().nonnegative().default(10 * 60 * 1000),
  // Rejected tokens are re-checked with exponential backoff: base * 2^(consecutive rejections - 1), capped at max.
  GMGN_SCAN_REJECT_CACHE_BASE_TTL_MS: z.coerce.number().int().nonnegative().default(60 * 1000),
  GMGN_SCAN_REJECT_CACHE_MAX_TTL_MS: z.coerce.number().int().nonnegative().default(10 * 60 * 1000),
  GMGN_DEXSCREENER_PAID_CACHE_TTL_MS: z.coerce.number().int().nonnegative().default(24 * 60 * 60 * 1000),
  GMGN_DEXSCREENER_UNPAID_CACHE_TTL_MS: z.coerce.number().int().nonnegative().default(90 * 1000),
  // When true, per-user feed filters run BEFORE the GMGN security call; tokens that no user's filters can accept
  // are skipped (not saved, so they will not appear in /latest, /all, /unbounded until a user's filters accept them).
  SCREENING_PREFILTER: envBoolean(false),
  // When true, a new token's notification waits for the GMGN ATH lookup (previous behaviour).
  SCREENING_NOTIFY_WAIT_FOR_ATH: envBoolean(false),
  SCREENING_ATH_REFRESH_MS: z.coerce.number().int().nonnegative().default(10 * 60 * 1000),
  SCREENING_MAX_ATH_PER_SCAN: z.coerce.number().int().nonnegative().default(3),
  SOLANA_RPC_URL: z.string().url().default("https://api.mainnet-beta.solana.com"),
  ROBINHOOD_RPC_URL: z.string().default(""),
  ROBINHOOD_TOKEN_URL_TEMPLATE: z.string().default("https://pump.fun/coin/{address}"),
  ROBINHOOD_NATIVE_DECIMALS: z.coerce.number().int().min(0).max(36).default(18),
  ROBINHOOD_NATIVE_SYMBOL: z.string().default("ETH"),
  ROBINHOOD_CHAIN_ID: z.coerce.number().int().refine((value) => value === 4663, "Robinhood chain ID must be 4663").default(4663),
  ROBINHOOD_UNISWAP_API_KEY: z.string().default(""),
  ROBINHOOD_UNISWAP_INTEGRATOR_FEE_RECIPIENT: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  ROBINHOOD_UNISWAP_INTEGRATOR_FEES_JSON: z.string().default(""),
  ROBINHOOD_UNISWAP_UNIVERSAL_ROUTER: z.string().default("0x8876789976decbfcbbbe364623c63652db8c0904"),
  ROBINHOOD_UNISWAP_LIVE_ENABLED: envBoolean(false),
  ROBINHOOD_UNISWAP_TESTED: envBoolean(false),
  UNISWAP_API_BASE_URL: z.string().url().default("https://trade-api.gateway.uniswap.org/v1"),
  WALLET_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, "WALLET_ENCRYPTION_KEY must be 32 bytes in hex"),
  JUPITER_API_KEY: z.string().default(""),
  JUPITER_PRICE_API: z.string().url().default("https://api.jup.ag/price/v3"),
  JUPITER_SWAP_V2_API: z.string().url().default("https://api.jup.ag/swap/v2"),
  JUPITER_REFERRAL_ACCOUNT: z.string().default("BRbthXbSFKbndyVnRicDz91wUiH113p62sipFfd47ZVt"),
  JUPITER_REFERRAL_FEE_BPS: z.coerce.number().int().min(50).max(255).default(50),
  X_ENRICHMENT_URL: z.preprocess((value) => value === "" ? undefined : value, z.string().url().optional()),
  X_ENRICHMENT_TOKEN: z.preprocess((value) => value === "" ? undefined : value, z.string().optional())
});

export const config = schema.parse(process.env);
