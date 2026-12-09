import { getFeedFilterRejections, type FeedCandidate, type FeedFilterSettings, type FeedStage } from "./feed-filters.js";

export type ScreeningStatusEntry = FeedCandidate & {
  address: string;
  name?: string;
  symbol?: string;
  stage: FeedStage;
  outcome: "passed-screening" | "security-rejected" | "incomplete";
  details?: readonly string[];
  filterResultsByUser?: Readonly<Record<string, readonly string[]>>;
};

export type ScreeningStatusReport = {
  completedAt: Date;
  entries: readonly ScreeningStatusEntry[];
  warning?: string;
};

export type ScreeningProgressPhase =
  | "loading-config"
  | "discovering-completed"
  | "processing-completed"
  | "discovering-unbounded"
  | "processing-unbounded";

export type ScreeningStatusProgress = {
  startedAt: Date;
  updatedAt: Date;
  phase: ScreeningProgressPhase;
  completedTotal?: number;
  completedProcessed: number;
  unboundedTotal?: number;
  unboundedProcessed: number;
  entries: readonly ScreeningStatusEntry[];
};

const wibFormatter = new Intl.DateTimeFormat("id-ID", {
  dateStyle: "medium",
  timeStyle: "medium",
  timeZone: "Asia/Jakarta"
});

const progressPhaseLabels: Record<ScreeningProgressPhase, string> = {
  "loading-config": "Memuat konfigurasi feed",
  "discovering-completed": "Mencari kandidat Completed",
  "processing-completed": "Memeriksa kandidat Completed",
  "discovering-unbounded": "Mencari kandidat Unbounded",
  "processing-unbounded": "Memeriksa kandidat Unbounded"
};

function progressHeaderLines(progress: ScreeningStatusProgress): string[] {
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - progress.updatedAt.getTime()) / 1000));
  return [
    "⏳ Screening sedang berjalan",
    `Tahap saat ini: ${progressPhaseLabels[progress.phase]}`,
    `Mulai: ${wibFormatter.format(progress.startedAt)} WIB`,
    `Update tahap: ${wibFormatter.format(progress.updatedAt)} WIB (${elapsedSeconds} detik lalu)`,
    `Completed diproses: ${progress.completedProcessed}/${progress.completedTotal ?? "menunggu discovery selesai"}`,
    `Unbounded diproses: ${progress.unboundedProcessed}/${progress.unboundedTotal ?? "menunggu discovery selesai"}`,
    "Status filter kandidat menggunakan snapshot konfigurasi feed pada siklus ini."
  ];
}

const filterReasonLabels: Record<string, string> = {
  source: "chain/sumber tidak sesuai",
  "GMGN category": "kategori GMGN",
  "minimum X mentions": "jumlah X mention di bawah batas minimum",
  "maximum X mentions": "jumlah X mention melewati batas maksimum",
  "maximum bonding age": "umur bonding melewati batas maksimum",
  "minimum token age": "umur token di bawah batas minimum",
  "maximum token age": "umur token melewati batas maksimum",
  "minimum market cap": "market cap di bawah batas minimum",
  "maximum market cap": "market cap melewati batas maksimum",
  "minimum 24h volume": "volume 24 jam di bawah batas minimum",
  "minimum holder count": "jumlah holder di bawah batas minimum",
  "maximum bundler rate": "bundler rate melewati batas maksimum",
  "minimum bonding-curve progress": "progress bonding curve di bawah batas minimum",
  "maximum rug ratio": "rug ratio melewati batas maksimum"
};

function sourceLabel(launchpad: string | undefined): string {
  if (!launchpad) return "Platform tidak diketahui";
  const normalized = launchpad.toLowerCase();
  if (normalized.includes("stonk")) return "Stonk.fun";
  if (normalized.includes("pump")) return "Pump.fun";
  return launchpad;
}

function tokenLabel(entry: ScreeningStatusEntry): string {
  const label = entry.name && entry.symbol
    ? `${entry.name} (${entry.symbol})`
    : entry.symbol ?? entry.name ?? entry.address;
  return label.replace(/\s+/g, " ").trim().slice(0, 100);
}

function entryResult(entry: ScreeningStatusEntry, feed: FeedFilterSettings, telegramUserId: number): { status: string; category: "passed" | "filtered" | "security" | "incomplete" } {
  if (entry.outcome === "security-rejected") {
    const reason = entry.details?.length ? `: ${entry.details.join("; ").slice(0, 220)}` : "";
    return { status: `Ditolak pemeriksaan keamanan${reason}`, category: "security" };
  }
  if (entry.outcome === "incomplete") {
    const reason = entry.details?.length ? `: ${entry.details.join("; ").slice(0, 220)}` : "";
    return { status: `Screening tidak selesai${reason}`, category: "incomplete" };
  }
  const rejections = entry.filterResultsByUser?.[String(telegramUserId)]
    ?? getFeedFilterRejections(feed, entry, entry.stage);
  if (rejections.length) {
    return {
      status: `Tidak lolos filter: ${rejections.map((reason) => filterReasonLabels[reason] ?? reason).join(", ")}`,
      category: "filtered"
    };
  }
  return { status: "Lolos filter feed", category: "passed" };
}

function candidateLine(entry: ScreeningStatusEntry, feed: FeedFilterSettings, telegramUserId: number): string {
  const stage = entry.stage === "completed" ? "COMPLETED" : "UNBOUNDED";
  const result = entryResult(entry, feed, telegramUserId);
  return `${stage} | ${sourceLabel(entry.launchpad)} | ${tokenLabel(entry)} — ${result.status}`;
}

function splitLines(lines: string[], maxMessageLength: number): string[] {
  const chunks: string[] = [];
  let chunk = "";
  for (const line of lines) {
    const safeLine = line.length > maxMessageLength ? `${line.slice(0, maxMessageLength - 1)}…` : line;
    const next = chunk ? `${chunk}\n${safeLine}` : safeLine;
    if (next.length > maxMessageLength && chunk) {
      chunks.push(chunk);
      chunk = safeLine;
    } else {
      chunk = next;
    }
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function statusResultLines(entries: readonly ScreeningStatusEntry[], feed: FeedFilterSettings, telegramUserId: number): string[] {
  return entries.map((entry) => candidateLine(entry, feed, telegramUserId));
}

export function formatScreeningStatus(report: ScreeningStatusReport, feed: FeedFilterSettings, telegramUserId: number, maxMessageLength = 3500): string[] {
  const results = report.entries.map((entry) => ({ entry, result: entryResult(entry, feed, telegramUserId) }));
  const count = (stage: FeedStage) => results.filter(({ entry }) => entry.stage === stage).length;
  const lines = [
    "📊 Status screening",
    `Selesai: ${wibFormatter.format(report.completedAt)} WIB`,
    `Token Completed: ${count("completed")} | Unbounded: ${count("unbounded")}`,
    `Lolos filter Anda: ${results.filter(({ result }) => result.category === "passed").length} | Tertahan filter feed: ${results.filter(({ result }) => result.category === "filtered").length}`,
    `Ditolak pemeriksaan keamanan: ${results.filter(({ result }) => result.category === "security").length} | Screening tidak selesai: ${results.filter(({ result }) => result.category === "incomplete").length}`,
    "Hasil filter memakai snapshot konfigurasi pada siklus screening ini.",
    "Lolos filter feed bukan jaminan auto-buy; auto-trade dan Anti-Rug memiliki pemeriksaan terpisah."
  ];
  if (report.warning) lines.push(`⚠️ ${report.warning}`);
  if (!results.length) lines.push("Tidak ada kandidat token pada siklus ini.");
  else {
    lines.push("", "Rincian kandidat:");
    lines.push(...statusResultLines(report.entries, feed, telegramUserId));
  }

  return splitLines(lines, maxMessageLength);
}

export function formatScreeningProgress(progress: ScreeningStatusProgress, feed: FeedFilterSettings, telegramUserId: number, maxMessageLength = 3500): string[] {
  const lines = progressHeaderLines(progress);
  const recentEntries = progress.entries.slice(-10);
  if (recentEntries.length) {
    lines.push("", "Kandidat yang sudah diperiksa (maks. 10 terbaru):");
    lines.push(...statusResultLines(recentEntries, feed, telegramUserId));
  } else {
    lines.push("", "Belum ada kandidat yang selesai diperiksa pada tahap ini.");
  }
  return splitLines(lines, maxMessageLength);
}

export function formatScreeningProgressMessage(progress: ScreeningStatusProgress, feed: FeedFilterSettings, telegramUserId: number): string {
  const lines = progressHeaderLines(progress);
  const recentEntries = progress.entries.slice(-3);
  if (recentEntries.length) {
    lines.push("", "Kandidat terbaru (maks. 3):");
    lines.push(...recentEntries.map((entry) => candidateLine(entry, feed, telegramUserId)));
  } else {
    lines.push("", "Belum ada kandidat yang selesai diperiksa pada tahap ini.");
  }
  return splitLines(lines, 3500)[0] ?? "Screening sedang berjalan.";
}
