import { PublicKey } from "@solana/web3.js";

export type AntiRugAssessment = {
  status: "pass" | "fail" | "unavailable";
  checkedAt: string;
  reasons: string[];
  providerRisks: string[];
  mintAuthorityActive: boolean | null;
  freezeAuthorityActive: boolean | null;
  top10HolderPercent: number | null;
  liquidityLockedPercent: number | null;
  graphInsidersDetected: number | null;
};

export type AntiRugThresholds = {
  antiRugMaxTop10HolderPercent: number;
  antiRugMinLiquidityLockPercent: number;
};

type RecordValue = Record<string, unknown>;
const REQUEST_TIMEOUT_MS = 8_000;
const pendingReports = new Map<string, Promise<unknown>>();
let lastRequestAt = 0;
let requestQueue: Promise<void> = Promise.resolve();

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as RecordValue
    : undefined;
}

function numberValue(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function validPercent(value: unknown): number | undefined {
  const parsed = numberValue(value);
  return parsed !== undefined && parsed >= 0 && parsed <= 100 ? parsed : undefined;
}

function authorityValue(value: unknown, label: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "string" && value.trim()) return value;
  throw new Error(`RugCheck returned an invalid ${label}`);
}

function unavailable(reasons: string[], checkedAt = new Date().toISOString()): AntiRugAssessment {
  return {
    status: "unavailable",
    checkedAt,
    reasons,
    providerRisks: [],
    mintAuthorityActive: null,
    freezeAuthorityActive: null,
    top10HolderPercent: null,
    liquidityLockedPercent: null,
    graphInsidersDetected: null
  };
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json() as Promise<unknown>;
}

function waitForRateLimit(): Promise<void> {
  const queued = requestQueue.then(async () => {
    const waitMs = Math.max(0, lastRequestAt + 1_000 - Date.now());
    if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    lastRequestAt = Date.now();
  });
  requestQueue = queued.catch(() => undefined);
  return queued;
}

async function fetchRugCheckReport(mint: string): Promise<unknown> {
  const pending = pendingReports.get(mint);
  if (pending) return pending;

  const request = (async () => {
    await waitForRateLimit();
    return fetchJson(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report`);
  })().finally(() => pendingReports.delete(mint));
  pendingReports.set(mint, request);
  return request;
}

function accountLabel(value: unknown): string {
  if (typeof value === "string") return value;
  const data = record(value);
  return [data?.name, data?.type, data?.label]
    .filter((part): part is string => typeof part === "string")
    .join(" ");
}

function liquidityAccounts(report: RecordValue): Set<string> {
  const accounts = new Set<string>();
  const markets = report.markets;
  if (Array.isArray(markets)) {
    for (const value of markets) {
      const pubkey = record(value)?.pubkey;
      if (typeof pubkey === "string" && pubkey) accounts.add(pubkey);
    }
  }
  const knownAccounts = record(report.knownAccounts);
  if (knownAccounts) {
    for (const [address, value] of Object.entries(knownAccounts)) {
      if (/pool|liquidity|market|amm|locker|raydium|orca|meteora|lp/i.test(accountLabel(value))) {
        accounts.add(address);
      }
    }
  }
  return accounts;
}

function topHolderPercent(report: RecordValue): number | undefined {
  if (!Array.isArray(report.topHolders) || report.topHolders.length === 0) return undefined;
  const totalHolders = numberValue(report.totalHolders);
  if (report.topHolders.length < 10 && (totalHolders === undefined || totalHolders > report.topHolders.length)) return undefined;
  const liquidity = liquidityAccounts(report);
  const owners = new Map<string, number>();

  for (const value of report.topHolders) {
    const holder = record(value);
    const owner = holder?.owner;
    const address = holder?.address;
    const percent = validPercent(holder?.pct);
    if (typeof owner !== "string" || !owner || typeof address !== "string" || !address || percent === undefined) return undefined;
    if (liquidity.has(owner) || liquidity.has(address)) continue;
    owners.set(owner, (owners.get(owner) ?? 0) + percent);
  }

  const topOwners = [...owners.values()].sort((left, right) => right - left).slice(0, 10);
  if (!topOwners.length) return undefined;
  const total = topOwners.reduce((sum, percent) => sum + percent, 0);
  return total <= 100 ? total : undefined;
}

function liquidityLockedPercent(report: RecordValue): number | undefined {
  if (!Array.isArray(report.markets) || report.markets.length === 0) return undefined;
  const percentages: number[] = [];
  for (const value of report.markets) {
    const market = record(value);
    const pubkey = market?.pubkey;
    const lp = record(market?.lp);
    const percent = validPercent(lp?.lpLockedPct);
    if (typeof pubkey !== "string" || !pubkey || percent === undefined) return undefined;
    percentages.push(percent);
  }
  return Math.min(...percentages);
}

function insiderCount(report: RecordValue): number | undefined {
  const count = numberValue(report.graphInsidersDetected);
  return count !== undefined && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

function providerRiskEvidence(report: RecordValue): string[] {
  if (!Array.isArray(report.risks)) return [];
  return report.risks.slice(0, 3).flatMap((value) => {
    const risk = record(value);
    if (!risk || typeof risk.name !== "string") return [];
    const name = risk.name.replace(/\s+/g, " ").trim();
    if (!name) return [];
    const level = typeof risk.level === "string" ? risk.level.replace(/\s+/g, " ").trim() : "";
    const riskValue = typeof risk.value === "string" || typeof risk.value === "number"
      ? String(risk.value).replace(/\s+/g, " ").trim()
      : "";
    return [[name, level ? `[${level}]` : "", riskValue ? `(${riskValue})` : ""].filter(Boolean).join(" ").slice(0, 180)];
  });
}

export function evaluateAntiRugReport(
  reportValue: unknown,
  thresholds: AntiRugThresholds,
  checkedAt = new Date().toISOString()
): AntiRugAssessment {
  const report = record(reportValue);
  const reasons: string[] = [];
  const missing: string[] = [];
  if (!report) return unavailable(["RugCheck report is missing or malformed"], checkedAt);

  const token = record(report.token);
  const mintAuthority = authorityValue(token?.mintAuthority, "mint authority");
  const freezeAuthority = authorityValue(token?.freezeAuthority, "freeze authority");
  const mintAuthorityActive = mintAuthority === undefined ? null : mintAuthority !== null;
  const freezeAuthorityActive = freezeAuthority === undefined ? null : freezeAuthority !== null;
  if (mintAuthorityActive === null) missing.push("mint authority is unavailable");
  else if (mintAuthorityActive) reasons.push("mint authority is active");
  if (freezeAuthorityActive === null) missing.push("freeze authority is unavailable");
  else if (freezeAuthorityActive) reasons.push("freeze authority is active");

  const score = validPercent(report.score_normalised);
  if (score === undefined) missing.push("RugCheck normalized score is unavailable");
  else if (score >= 21) reasons.push(`score_normalised is ${score} (must be below 21)`);

  const top10 = topHolderPercent(report);
  if (top10 === undefined) missing.push("top-holder data or LP classification is incomplete");
  else if (top10 > thresholds.antiRugMaxTop10HolderPercent) {
    reasons.push(`top-10 holders own ${top10.toFixed(2)}% (maximum ${thresholds.antiRugMaxTop10HolderPercent}%)`);
  }

  const locked = liquidityLockedPercent(report);
  if (locked === undefined) missing.push("LP lock percentage is unavailable");
  else if (locked < thresholds.antiRugMinLiquidityLockPercent) {
    reasons.push(`LP lock is ${locked.toFixed(2)}% (minimum ${thresholds.antiRugMinLiquidityLockPercent}%)`);
  }

  const insiders = insiderCount(report);
  if (insiders === undefined) missing.push("RugCheck insider count is unavailable");
  else if (insiders > 0) reasons.push(`${insiders} active insider account(s) detected`);

  const status = reasons.length > 0 ? "fail" : missing.length > 0 ? "unavailable" : "pass";
  return {
    status,
    checkedAt,
    reasons: [...reasons, ...missing],
    providerRisks: providerRiskEvidence(report),
    mintAuthorityActive,
    freezeAuthorityActive,
    top10HolderPercent: top10 ?? null,
    liquidityLockedPercent: locked ?? null,
    graphInsidersDetected: insiders ?? null
  };
}

export async function checkAntiRug(
  mint: string,
  thresholds: AntiRugThresholds
): Promise<AntiRugAssessment> {
  try {
    new PublicKey(mint);
  } catch {
    return unavailable(["Token mint address is invalid"]);
  }

  let report: unknown;
  try {
    report = await fetchRugCheckReport(mint);
  } catch (error) {
    const status = error instanceof Error && /^HTTP \d+$/.test(error.message) ? ` (${error.message})` : "";
    return unavailable([`RugCheck public API request failed${status}`]);
  }
  const checkedAt = new Date().toISOString();
  try {
    return evaluateAntiRugReport(report, thresholds, checkedAt);
  } catch {
    return unavailable(["RugCheck report is malformed or missing required fields"], checkedAt);
  }
}

export function formatAntiRugAssessment(assessment: AntiRugAssessment): string {
  const details = [
    `mint authority ${assessment.mintAuthorityActive === false ? "disabled" : assessment.mintAuthorityActive === true ? "active" : "unknown"}`,
    `freeze authority ${assessment.freezeAuthorityActive === false ? "disabled" : assessment.freezeAuthorityActive === true ? "active" : "unknown"}`,
    `Top 10 ${assessment.top10HolderPercent === null ? "unknown" : `${assessment.top10HolderPercent.toFixed(2)}%`}`,
    `LP locked ${assessment.liquidityLockedPercent === null ? "unknown" : `${assessment.liquidityLockedPercent.toFixed(2)}%`}`,
    `insiders ${assessment.graphInsidersDetected === null ? "unknown" : assessment.graphInsidersDetected}`
  ];
  const flags = assessment.providerRisks.length ? `; RugCheck flags: ${assessment.providerRisks.join("; ")}` : "";
  return `${assessment.status.toUpperCase()}: ${details.join("; ")}${assessment.reasons.length ? `; ${assessment.reasons.join("; ")}` : ""}${flags}; source=RugCheck public API; checkedAt=${assessment.checkedAt}`;
}
