import { DatabaseCompany } from "./types";

// One company can have several US listings: share classes (GOOG/GOOGL,
// BRK-A/BRK-B), preferreds, and old tickers FMP keeps quoting after a rename
// (FI → FISV, MMC → MRSH). The table shows one row per company; every
// listing keeps its own row in the data so `/api/company` can answer for any
// ticker someone holds. Rows that are not the displayed listing carry
// `duplicate_of` (the displayed symbol) and are hidden from every table read
// in lib/db.ts.

// A listing whose last trade is older than this is a dead ticker (renamed or
// delisted) — its stale price would otherwise give it a stale market cap.
const STALE_TRADE_MS = 7 * 24 * 60 * 60 * 1000;

// Normalize company name for grouping: lowercase, strip suffixes like "Inc", "Corp", "Ltd", etc.
export function normalizeCompanyName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[,.]|'s\b/g, "")
    .replace(/\b(inc|corp|corporation|ltd|limited|plc|sa|se|nv|ag|co|group|holdings|holding|class [a-z])\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isTrading(row: DatabaseCompany, now: number): boolean {
  // Rows scraped before last_trade_at existed count as trading.
  if (!row.last_trade_at) return true;
  return now - new Date(row.last_trade_at).getTime() <= STALE_TRADE_MS;
}

// Order of preference for the displayed listing: still trading, then highest
// average volume (stable day to day, unlike market cap, which FMP reports at
// company level for GOOG and GOOGL alike so the winner flipped on a fraction of
// a percent of price), then market cap, then symbol for determinism.
function compareListings(a: DatabaseCompany, b: DatabaseCompany, now: number): number {
  return (
    Number(isTrading(b, now)) - Number(isTrading(a, now)) ||
    (b.average_volume ?? -1) - (a.average_volume ?? -1) ||
    (b.market_cap ?? 0) - (a.market_cap ?? 0) ||
    a.symbol.localeCompare(b.symbol)
  );
}

export interface ListingGroup {
  displayed: string;
  others: string[];
}

// Group rows into companies and set `duplicate_of` on every row (null on the
// displayed listing). Grouping is by normalized name, split by SEC CIK when
// listings carry different ones — same-name, different-company pairs (First
// BanCorp FBP vs First Bancorp FBNC, Blue Owl OWL vs OBDC) stay separate.
// Within a group every still-trading listing gets the largest market cap among
// them: FMP sometimes reports only that class's slice (BRK-B ≈ $816B of a
// $1.25T company), and the company is worth at least each slice.
export function markDuplicateListings(rows: DatabaseCompany[], now = Date.now()): ListingGroup[] {
  const byName = new Map<string, DatabaseCompany[]>();
  for (const row of rows) {
    const key = normalizeCompanyName(row.name || row.symbol);
    const group = byName.get(key) ?? [];
    group.push(row);
    byName.set(key, group);
  }

  const groups: DatabaseCompany[][] = [];
  for (const nameGroup of byName.values()) {
    const ciks = new Set(nameGroup.map((r) => r.cik).filter(Boolean));
    if (ciks.size <= 1) {
      groups.push(nameGroup);
      continue;
    }
    // Distinct companies sharing a name. Rows without a CIK can't be placed,
    // so each stands alone.
    const byCik = new Map<string, DatabaseCompany[]>();
    for (const row of nameGroup) {
      if (!row.cik) {
        groups.push([row]);
        continue;
      }
      const g = byCik.get(row.cik) ?? [];
      g.push(row);
      byCik.set(row.cik, g);
    }
    groups.push(...byCik.values());
  }

  const result: ListingGroup[] = [];
  for (const group of groups) {
    if (group.length === 1) {
      group[0].duplicate_of = null;
      continue;
    }
    group.sort((a, b) => compareListings(a, b, now));
    const [displayed, ...others] = group;
    displayed.duplicate_of = null;
    for (const row of others) row.duplicate_of = displayed.symbol;

    const trading = group.filter((r) => isTrading(r, now));
    const companyCap = Math.max(...trading.map((r) => r.market_cap ?? 0));
    if (companyCap > 0) {
      for (const row of trading) row.market_cap = companyCap;
    }
    result.push({ displayed: displayed.symbol, others: others.map((r) => r.symbol) });
  }
  return result;
}

// Rank displayed listings by market cap; other listings take their displayed
// sibling's rank. Sorts `rows` in place (displayed order first).
export function assignRanks(rows: DatabaseCompany[]): void {
  rows.sort((a, b) => (b.market_cap || 0) - (a.market_cap || 0));
  const rankBySymbol = new Map<string, number>();
  let rank = 0;
  for (const row of rows) {
    if (!row.duplicate_of) rankBySymbol.set(row.symbol, ++rank);
  }
  for (const row of rows) {
    row.rank = rankBySymbol.get(row.duplicate_of ?? row.symbol) ?? null;
  }
}
