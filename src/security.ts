type SecurityRecord = Record<string, unknown>;

export type TokenSecurityResult = {
  safe: boolean;
  reasons: string[];
};

export function attachSecurityResult(rawData: unknown, result: TokenSecurityResult): unknown {
  const source = record(rawData);
  return {
    ...(source ?? { sourceData: rawData }),
    _securityCheck: { checkedAt: new Date().toISOString(), safe: result.safe, reasons: result.reasons }
  };
}

const MAX_RISK_RATIO = 0.3;
const MAX_TAX_RATIO = 0.1;
const MIN_LOCK_RATIO = 0.5;

function record(value: unknown): SecurityRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as SecurityRecord
    : undefined;
}

function firstValue(source: SecurityRecord, keys: string[]): unknown {
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null) return source[key];
  }
  return undefined;
}

function flag(value: unknown): boolean | undefined {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (["yes", "true", "1", "burn", "burned", "renounced"].includes(normalized)) return true;
  if (["no", "false", "0", "none"].includes(normalized)) return false;
  return undefined;
}

function ratio(value: unknown): number | undefined {
  if (value === "") return 0;
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function evaluateTokenSecurity(value: unknown, chain: string): TokenSecurityResult {
  const security = record(value);
  if (!security) return { safe: false, reasons: ["security response is missing or malformed"] };

  const reasons: string[] = [];
  const honeypot = flag(firstValue(security, ["is_honeypot", "honeypot"]));
  if (honeypot === true) reasons.push("honeypot detected");
  else if (chain !== "sol" && honeypot !== false) reasons.push("honeypot status is unknown");

  const sellTax = ratio(security.sell_tax);
  if (sellTax === undefined) {
    if (chain !== "sol") reasons.push("sell tax is unknown");
  } else if (sellTax > MAX_TAX_RATIO) {
    reasons.push("sell tax exceeds 10%");
  }

  const openSource = flag(firstValue(security, ["open_source", "is_open_source"]));
  if (chain !== "sol" && openSource !== true) reasons.push("contract source is not verified");

  if (chain === "sol") {
    const mintRenounced = flag(firstValue(security, ["renounced_mint", "mint_authority_renounced"]));
    const freezeRenounced = flag(firstValue(security, ["renounced_freeze_account", "freeze_authority_renounced"]));
    if (mintRenounced !== true) reasons.push("mint authority is active or unknown");
    if (freezeRenounced !== true) reasons.push("freeze authority is active or unknown");
  } else {
    const ownershipRenounced = flag(firstValue(security, ["owner_renounced", "is_renounced"]));
    if (ownershipRenounced !== true) reasons.push("contract ownership is active or unknown");
  }

  const mintable = flag(firstValue(security, ["mintable", "is_mintable"]));
  if (mintable === true) reasons.push("token is mintable");
  else if (chain !== "sol" && mintable !== false) reasons.push("mintability is unknown");

  const topHolderRate = ratio(security.top_10_holder_rate);
  if (topHolderRate === undefined) reasons.push("top-10 holder concentration is unknown");
  else if (topHolderRate >= MAX_RISK_RATIO) reasons.push("top-10 holders own at least 30%");

  for (const [label, keys] of [
    ["developer", ["dev_team_hold_rate", "creator_balance_rate"]],
    ["insider", ["suspected_insider_hold_rate"]]
  ] as const) {
    const concentration = ratio(firstValue(security, [...keys]));
    if (concentration !== undefined && concentration >= MAX_RISK_RATIO) reasons.push(`${label} holdings are at least 30%`);
  }

  const burnStatus = flag(security.burn_status);
  const lockRatio = ratio(firstValue(security, ["lock_percent", "locked_percent"]));
  const liquidityLocked = burnStatus === true || (lockRatio !== undefined && lockRatio >= MIN_LOCK_RATIO);
  if (!liquidityLocked) reasons.push("liquidity is not confirmed burned or at least 50% locked");

  const blacklist = flag(firstValue(security, ["blacklist", "has_blacklist", "is_blacklisted"]));
  if (blacklist === true) reasons.push("blacklist or wallet-blocking permission detected");

  return { safe: reasons.length === 0, reasons };
}