import path from "path";
import fs from "fs";
import { Company, DatabaseCompany, CompaniesQueryParams, PriceQuote, PresetConfig, ShareClassAlias } from "./types";
import { detectDataQualityIssues } from "./data-quality";

const jsonPath = path.join(process.cwd(), "data", "companies.json");
const presetsJsonPath = path.join(process.cwd(), "data", "presets.json");

// JSON data structure
interface JsonData {
  companies: DatabaseCompany[];
  lastUpdated: string | null;
  exportedAt: string;
  // Dropped share class → kept sibling (written by the scraper's dedup).
  shareClassAliases?: Record<string, ShareClassAlias>;
}

function calculatePctTo52WeekHigh(price: number | null, week52High: number | null): number | null {
  if (price === null || week52High === null || price <= 0) {
    return null;
  }
  return ((week52High - price) / price) * 100;
}

function calculateForwardEPSGrowth(forwardEPS: number | null, ttmEPS: number | null): number | null {
  if (forwardEPS === null || ttmEPS === null || forwardEPS <= 0 || ttmEPS <= 0) {
    return null;
  }
  return (forwardEPS / ttmEPS) - 1;
}

// Cache for blob data to avoid repeated fetches within a request
let blobDataCache: { data: JsonData; fetchedAt: number } | null = null;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour cache (data updates daily via scraper)

// Convert JSON record to Company type. Quality issues are computed at scrape
// time and stored on the row; for legacy rows that predate the field we
// recompute on the fly so the read path keeps working without re-scraping.
function dbRowToCompany(row: DatabaseCompany): Company {
  const week52High = row.week_52_high ?? null;
  const price = row.price;
  const dataQualityIssues =
    row.data_quality_issues != null ? row.data_quality_issues : detectDataQualityIssues(row);
  return {
    symbol: row.symbol,
    name: row.name,
    rank: row.rank ?? 0,
    marketCap: row.market_cap,
    price,
    week52High,
    pctTo52WeekHigh: calculatePctTo52WeekHigh(price, week52High),
    dailyChangePercent: row.daily_change_percent,
    earnings: row.earnings,
    revenue: row.revenue,
    revenueAnnual: row.revenue_annual ?? null,
    epsAnnual: row.eps_annual ?? null,
    peRatio: row.pe_ratio,
    ttmEPS: row.ttm_eps ?? null,
    forwardPE: row.forward_pe ?? null,
    forwardEPS: row.forward_eps ?? null,
    forwardEPSDate: row.forward_eps_date ?? null,
    forwardEPSBasis: row.forward_eps_basis ?? null,
    forwardEPSGrowth: calculateForwardEPSGrowth(row.forward_eps ?? null, row.ttm_eps ?? null),
    forwardPENext: row.forward_pe_next ?? null,
    forwardEPSNext: row.forward_eps_next ?? null,
    forwardEPSNextDate: row.forward_eps_next_date ?? null,
    forwardPENext2: row.forward_pe_next2 ?? null,
    forwardEPSNext2: row.forward_eps_next2 ?? null,
    forwardEPSNext2Date: row.forward_eps_next2_date ?? null,
    dividendPercent: row.dividend_percent,
    operatingMargin: row.operating_margin,
    revenueGrowth5Y: row.revenue_growth_5y ?? null,
    revenueGrowth3Y: row.revenue_growth_3y ?? null,
    epsGrowth5Y: row.eps_growth_5y ?? null,
    epsGrowth3Y: row.eps_growth_3y ?? null,
    freeCashFlow: row.free_cash_flow ?? null,
    netDebt: row.net_debt ?? null,
    country: row.country,
    sector: row.sector ?? "",
    industry: row.industry ?? "",
    lastUpdated: row.last_updated,
    dataQualityIssues,
  };
}

export function mergeLiveQuotes(
  companies: Company[],
  quotes: Map<string, PriceQuote>,
  options: { recomputeRanks?: boolean } = {}
): Company[] {
  const merged = companies.map((company) => {
    const quote = quotes.get(company.symbol);
    if (!quote) {
      return { ...company };
    }

    const livePrice = quote.price ?? company.price;

    // Dynamically calculate forwardPE using live price
    let dynamicForwardPE = company.forwardPE;
    if (livePrice && company.forwardEPS && company.forwardEPS > 0) {
      dynamicForwardPE = livePrice / company.forwardEPS;
    }

    let dynamicForwardPENext = company.forwardPENext;
    if (livePrice && company.forwardEPSNext && company.forwardEPSNext > 0) {
      dynamicForwardPENext = livePrice / company.forwardEPSNext;
    }

    let dynamicForwardPENext2 = company.forwardPENext2;
    if (livePrice && company.forwardEPSNext2 && company.forwardEPSNext2 > 0) {
      dynamicForwardPENext2 = livePrice / company.forwardEPSNext2;
    }

    // Dynamically calculate peRatio using live price
    let dynamicPERatio = company.peRatio;
    if (livePrice && company.ttmEPS && company.ttmEPS > 0) {
      dynamicPERatio = livePrice / company.ttmEPS;
    }

    // Prefer Yahoo's running fiftyTwoWeekHigh — it already incorporates
    // today's intraday peak and persists it after the price recedes, so a
    // stock that touched a new high earlier still shows a non-zero pct
    // once it pulls back. Fall back to the stored value (and never go
    // backwards) in case Yahoo briefly returns null or a stale value.
    const liveYearHigh = quote.yearHigh ?? null;
    const effectiveHigh =
      liveYearHigh !== null && company.week52High !== null
        ? Math.max(liveYearHigh, company.week52High)
        : liveYearHigh ?? company.week52High;

    return {
      ...company,
      // Current dataset symbols are US-listed shares/ADRs, so Yahoo's USD market cap aligns with storage.
      marketCap: quote.marketCap ?? company.marketCap,
      price: livePrice,
      week52High: effectiveHigh,
      pctTo52WeekHigh: calculatePctTo52WeekHigh(livePrice, effectiveHigh),
      dailyChangePercent: quote.changePercent ?? company.dailyChangePercent,
      peRatio: dynamicPERatio,
      forwardPE: dynamicForwardPE,
      forwardPENext: dynamicForwardPENext,
      forwardPENext2: dynamicForwardPENext2,
    };
  });

  if (options.recomputeRanks) {
    const ranksBySymbol = new Map<string, number>();
    [...merged]
      .sort((a, b) => (b.marketCap || 0) - (a.marketCap || 0))
      .forEach((company, index) => {
        ranksBySymbol.set(company.symbol, index + 1);
      });

    return merged.map((company) => ({
      ...company,
      rank: ranksBySymbol.get(company.symbol) ?? company.rank,
    }));
  }

  return merged;
}

// Convert Company to JSON storage format
function companyToDbRow(company: Partial<Company> & { symbol: string }, lastUpdated: string): DatabaseCompany {
  return {
    symbol: company.symbol,
    name: company.name || "",
    rank: company.rank ?? null,
    market_cap: company.marketCap ?? null,
    price: company.price ?? null,
    week_52_high: company.week52High ?? null,
    daily_change_percent: company.dailyChangePercent ?? null,
    earnings: company.earnings ?? null,
    revenue: company.revenue ?? null,
    revenue_annual: company.revenueAnnual ?? null,
    eps_annual: company.epsAnnual ?? null,
    pe_ratio: company.peRatio ?? null,
    ttm_eps: company.ttmEPS ?? null,
    forward_pe: company.forwardPE ?? null,
    forward_eps: company.forwardEPS ?? null,
    forward_eps_date: company.forwardEPSDate ?? null,
    forward_eps_basis: company.forwardEPSBasis ?? null,
    forward_pe_next: company.forwardPENext ?? null,
    forward_eps_next: company.forwardEPSNext ?? null,
    forward_eps_next_date: company.forwardEPSNextDate ?? null,
    forward_pe_next2: company.forwardPENext2 ?? null,
    forward_eps_next2: company.forwardEPSNext2 ?? null,
    forward_eps_next2_date: company.forwardEPSNext2Date ?? null,
    dividend_percent: company.dividendPercent ?? null,
    operating_margin: company.operatingMargin ?? null,
    revenue_growth_5y: company.revenueGrowth5Y ?? null,
    revenue_growth_3y: company.revenueGrowth3Y ?? null,
    eps_growth_5y: company.epsGrowth5Y ?? null,
    eps_growth_3y: company.epsGrowth3Y ?? null,
    free_cash_flow: company.freeCashFlow ?? null,
    net_debt: company.netDebt ?? null,
    country: company.country || "",
    sector: company.sector ?? "",
    industry: company.industry ?? "",
    last_updated: lastUpdated,
    data_quality_issues: company.dataQualityIssues ?? null,
  };
}

// Load JSON data from Vercel Blob in production, local file in development
async function loadJsonDataAsync(): Promise<JsonData> {
  const blobUrl = process.env.BLOB_URL;

  if (blobUrl) {
    // Check cache first
    if (blobDataCache && Date.now() - blobDataCache.fetchedAt < CACHE_TTL_MS) {
      return blobDataCache.data;
    }

    // Fetch from Vercel Blob
    // Use no-store to avoid stale Data Cache; in-memory blobDataCache handles request caching
    const response = await fetch(blobUrl, {
      cache: "no-store",
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch from Blob: ${response.status}`);
    }

    const data = await response.json();
    blobDataCache = { data, fetchedAt: Date.now() };
    return data;
  }

  // Fallback to local file for development
  return loadJsonDataSync();
}

// Synchronous load for backward compatibility (local development)
function loadJsonDataSync(): JsonData {
  const data = fs.readFileSync(jsonPath, "utf-8");
  return JSON.parse(data);
}

// Write companies to JSON file (used by scraper)
export function writeCompanies(
  companies: Array<Partial<Company> & { symbol: string }>,
  lastUpdated: string | null = null
): void {
  const timestamp = lastUpdated || new Date().toISOString();

  const dbCompanies = companies.map((c) => companyToDbRow(c, timestamp));

  const jsonData: JsonData = {
    companies: dbCompanies,
    lastUpdated: timestamp,
    exportedAt: new Date().toISOString(),
  };

  // Ensure data directory exists
  const dataDir = path.dirname(jsonPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  fs.writeFileSync(jsonPath, JSON.stringify(jsonData, null, 2));
}

// Get all companies with filtering and sorting
// Split a search string into lowercase terms. Commas separate terms so a
// user can look up several tickers at once ("TSM, AMZN, MSFT"); spaces are
// kept inside a term so multi-word names ("Berkshire Hathaway") still match
// as a phrase.
export function parseSearchTerms(search: string | undefined | null): string[] {
  if (!search) return [];
  const seen = new Set<string>();
  for (const raw of search.split(",")) {
    const term = raw.trim().toLowerCase();
    if (term && !seen.has(term)) seen.add(term);
  }
  return Array.from(seen);
}

// A term matches at the start of the ticker or at the start of any word in
// the name — so "TSM" finds TSMC but not Huntsman, "hath" finds Berkshire
// Hathaway, and "berkshire hathaway" matches as a phrase.
function matchesSearch(company: Company, terms: string[]): boolean {
  const symbol = company.symbol.toLowerCase();
  const name = company.name.toLowerCase();
  return terms.some((term) => {
    if (symbol.startsWith(term)) return true;
    let idx = name.indexOf(term);
    while (idx !== -1) {
      if (idx === 0 || !/[a-z0-9]/.test(name[idx - 1])) return true;
      idx = name.indexOf(term, idx + 1);
    }
    return false;
  });
}

function isExactSymbolMatch(company: Company, terms: string[]): boolean {
  const symbol = company.symbol.toLowerCase();
  return terms.some((term) => term === symbol);
}

// Optional quotes parameter allows live price data to be used for sorting
export async function getCompanies(
  params: CompaniesQueryParams = {},
  quotes?: Map<string, PriceQuote>
): Promise<{ companies: Company[]; total: number; hiddenForQuality: number; hiddenEntries: Company[]; usdEstimateEntries: Company[] }> {
  const jsonData = await loadJsonDataAsync();

  let companies = jsonData.companies.map(dbRowToCompany);

  // If quotes provided, merge live data before thresholding, filtering, sorting, and display.
  if (quotes) {
    companies = mergeLiveQuotes(companies, quotes, { recomputeRanks: true });
  }

  // Source data only contains scrape-time $1B+ companies, so live quotes can
  // remove names below $1B but cannot add new entrants until the next scrape.
  companies = companies.filter(
    (c) => c.marketCap !== null && c.marketCap >= 1_000_000_000
  );

  // Universe-level data quality filter, independent of user filters. The hidden
  // count is reported back to the UI so users see when corruption rates spike.
  const universe = companies;
  const hiddenEntries = universe
    .filter((c) => c.dataQualityIssues.length > 0)
    .sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0));
  const hiddenForQuality = hiddenEntries.length;
  companies = universe.filter((c) => c.dataQualityIssues.length === 0);

  // Universe-level provenance note (independent of user filters, like the quality
  // filter above): companies whose forward EPS came from a USD-denominated FMP
  // estimate, so no FX conversion was applied. Surfaced in the footer for
  // transparency — these rows are NOT hidden, just flagged.
  const usdEstimateEntries = companies
    .filter((c) => c.forwardEPSBasis === "usd")
    .sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0));

  const {
    search,
    sortBy = "rank",
    sortOrder = "asc",
    minMarketCap,
    maxMarketCap,
    minEarnings,
    maxEarnings,
    minRevenue,
    maxRevenue,
    minPERatio,
    maxPERatio,
    minForwardPE,
    maxForwardPE,
    minForwardPENext,
    maxForwardPENext,
    minForwardPENext2,
    maxForwardPENext2,
    minForwardEPSGrowth,
    maxForwardEPSGrowth,
    minDividend,
    maxDividend,
    minOperatingMargin,
    maxOperatingMargin,
    minRevenueGrowth,
    maxRevenueGrowth,
    minRevenueGrowth3Y,
    maxRevenueGrowth3Y,
    minEPSGrowth,
    maxEPSGrowth,
    minEPSGrowth3Y,
    maxEPSGrowth3Y,
    minPctTo52WeekHigh,
    maxPctTo52WeekHigh,
    minFreeCashFlow,
    maxFreeCashFlow,
    minNetDebt,
    maxNetDebt,
    country,
    sector,
    industry,
    limit = 100,
    offset = 0,
  } = params;

  // Apply search filter. An explicit lookup searches the whole universe,
  // including rows the quality checks hide from the leaderboard — a user who
  // types a ticker should see it (flagged in the UI) rather than nothing.
  const searchTerms = parseSearchTerms(search);
  if (searchTerms.length > 0) {
    companies = universe.filter((c) => matchesSearch(c, searchTerms));
  }

  // Apply country filter
  if (country) {
    companies = companies.filter((c) => c.country === country);
  }

  // Apply sector filter
  if (sector) {
    companies = companies.filter((c) => c.sector === sector);
  }

  // Apply industry filter
  if (industry) {
    companies = companies.filter((c) => c.industry === industry);
  }

  // Apply market cap filters (values in billions, stored in raw)
  if (minMarketCap !== undefined) {
    const minRaw = minMarketCap * 1_000_000_000;
    companies = companies.filter((c) => c.marketCap !== null && c.marketCap >= minRaw);
  }
  if (maxMarketCap !== undefined) {
    const maxRaw = maxMarketCap * 1_000_000_000;
    companies = companies.filter((c) => c.marketCap !== null && c.marketCap <= maxRaw);
  }

  // Apply earnings filters (values in billions, stored in raw)
  if (minEarnings !== undefined) {
    const minRaw = minEarnings * 1_000_000_000;
    companies = companies.filter((c) => c.earnings !== null && c.earnings >= minRaw);
  }
  if (maxEarnings !== undefined) {
    const maxRaw = maxEarnings * 1_000_000_000;
    companies = companies.filter((c) => c.earnings !== null && c.earnings <= maxRaw);
  }

  // Apply revenue filters (values in billions, stored in raw)
  if (minRevenue !== undefined) {
    const minRaw = minRevenue * 1_000_000_000;
    companies = companies.filter((c) => c.revenue !== null && c.revenue >= minRaw);
  }
  if (maxRevenue !== undefined) {
    const maxRaw = maxRevenue * 1_000_000_000;
    companies = companies.filter((c) => c.revenue !== null && c.revenue <= maxRaw);
  }

  // Apply free cash flow filters (TTM, values in billions, stored in raw)
  if (minFreeCashFlow !== undefined) {
    const minRaw = minFreeCashFlow * 1_000_000_000;
    companies = companies.filter((c) => c.freeCashFlow !== null && c.freeCashFlow >= minRaw);
  }
  if (maxFreeCashFlow !== undefined) {
    const maxRaw = maxFreeCashFlow * 1_000_000_000;
    companies = companies.filter((c) => c.freeCashFlow !== null && c.freeCashFlow <= maxRaw);
  }

  // Apply net debt filters (values in billions, stored in raw; negative = net cash)
  if (minNetDebt !== undefined) {
    const minRaw = minNetDebt * 1_000_000_000;
    companies = companies.filter((c) => c.netDebt !== null && c.netDebt >= minRaw);
  }
  if (maxNetDebt !== undefined) {
    const maxRaw = maxNetDebt * 1_000_000_000;
    companies = companies.filter((c) => c.netDebt !== null && c.netDebt <= maxRaw);
  }

  // Apply P/E ratio filters
  if (minPERatio !== undefined) {
    companies = companies.filter((c) => c.peRatio !== null && c.peRatio >= minPERatio);
  }
  if (maxPERatio !== undefined) {
    companies = companies.filter((c) => c.peRatio !== null && c.peRatio <= maxPERatio);
  }

  // Apply dividend filters
  if (minDividend !== undefined) {
    companies = companies.filter((c) => c.dividendPercent !== null && c.dividendPercent >= minDividend);
  }
  if (maxDividend !== undefined) {
    companies = companies.filter((c) => c.dividendPercent !== null && c.dividendPercent <= maxDividend);
  }

  // Apply operating margin filters
  if (minOperatingMargin !== undefined) {
    companies = companies.filter((c) => c.operatingMargin !== null && c.operatingMargin >= minOperatingMargin);
  }
  if (maxOperatingMargin !== undefined) {
    companies = companies.filter((c) => c.operatingMargin !== null && c.operatingMargin <= maxOperatingMargin);
  }

  // Apply forward PE filters
  if (minForwardPE !== undefined) {
    companies = companies.filter((c) => c.forwardPE !== null && c.forwardPE >= minForwardPE);
  }
  if (maxForwardPE !== undefined) {
    companies = companies.filter((c) => c.forwardPE !== null && c.forwardPE <= maxForwardPE);
  }

  // Apply next-FY forward PE filters
  if (minForwardPENext !== undefined) {
    companies = companies.filter((c) => c.forwardPENext !== null && c.forwardPENext >= minForwardPENext);
  }
  if (maxForwardPENext !== undefined) {
    companies = companies.filter((c) => c.forwardPENext !== null && c.forwardPENext <= maxForwardPENext);
  }

  // Apply FY+2 forward PE filters
  if (minForwardPENext2 !== undefined) {
    companies = companies.filter((c) => c.forwardPENext2 !== null && c.forwardPENext2 >= minForwardPENext2);
  }
  if (maxForwardPENext2 !== undefined) {
    companies = companies.filter((c) => c.forwardPENext2 !== null && c.forwardPENext2 <= maxForwardPENext2);
  }

  // Apply forward EPS growth filters (values as decimals, e.g., 0.10 = 10%)
  if (minForwardEPSGrowth !== undefined) {
    companies = companies.filter((c) => c.forwardEPSGrowth !== null && c.forwardEPSGrowth >= minForwardEPSGrowth);
  }
  if (maxForwardEPSGrowth !== undefined) {
    companies = companies.filter((c) => c.forwardEPSGrowth !== null && c.forwardEPSGrowth <= maxForwardEPSGrowth);
  }

  // Apply revenue growth filters (values as decimals, e.g., 0.10 = 10%)
  if (minRevenueGrowth !== undefined) {
    companies = companies.filter((c) => c.revenueGrowth5Y !== null && c.revenueGrowth5Y >= minRevenueGrowth);
  }
  if (maxRevenueGrowth !== undefined) {
    companies = companies.filter((c) => c.revenueGrowth5Y !== null && c.revenueGrowth5Y <= maxRevenueGrowth);
  }

  // Apply EPS growth filters (values as decimals, e.g., 0.10 = 10%)
  if (minEPSGrowth !== undefined) {
    companies = companies.filter((c) => c.epsGrowth5Y !== null && c.epsGrowth5Y >= minEPSGrowth);
  }
  if (maxEPSGrowth !== undefined) {
    companies = companies.filter((c) => c.epsGrowth5Y !== null && c.epsGrowth5Y <= maxEPSGrowth);
  }

  // Apply 3Y revenue growth filters (values as decimals, e.g., 0.10 = 10%)
  if (minRevenueGrowth3Y !== undefined) {
    companies = companies.filter((c) => c.revenueGrowth3Y !== null && c.revenueGrowth3Y >= minRevenueGrowth3Y);
  }
  if (maxRevenueGrowth3Y !== undefined) {
    companies = companies.filter((c) => c.revenueGrowth3Y !== null && c.revenueGrowth3Y <= maxRevenueGrowth3Y);
  }

  // Apply 3Y EPS growth filters (values as decimals, e.g., 0.10 = 10%)
  if (minEPSGrowth3Y !== undefined) {
    companies = companies.filter((c) => c.epsGrowth3Y !== null && c.epsGrowth3Y >= minEPSGrowth3Y);
  }
  if (maxEPSGrowth3Y !== undefined) {
    companies = companies.filter((c) => c.epsGrowth3Y !== null && c.epsGrowth3Y <= maxEPSGrowth3Y);
  }

  // Apply % to 52W high filters (values as percentage points, e.g., 20 = 20%)
  if (minPctTo52WeekHigh !== undefined) {
    companies = companies.filter((c) => c.pctTo52WeekHigh !== null && c.pctTo52WeekHigh >= minPctTo52WeekHigh);
  }
  if (maxPctTo52WeekHigh !== undefined) {
    companies = companies.filter((c) => c.pctTo52WeekHigh !== null && c.pctTo52WeekHigh <= maxPctTo52WeekHigh);
  }

  const total = companies.length;

  // Apply sorting. With a search active, exact ticker matches float to the
  // top so "A" or "TSM" lead with Agilent / TSMC rather than whichever
  // substring hit happens to sort first; the requested sort orders the rest.
  companies.sort((a, b) => {
    if (searchTerms.length > 0) {
      const aExact = isExactSymbolMatch(a, searchTerms) ? 0 : 1;
      const bExact = isExactSymbolMatch(b, searchTerms) ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
    }

    const aVal = a[sortBy];
    const bVal = b[sortBy];

    if (aVal === null || aVal === undefined) return 1;
    if (bVal === null || bVal === undefined) return -1;

    if (typeof aVal === "string" && typeof bVal === "string") {
      return sortOrder === "asc" ? aVal.localeCompare(bVal) : bVal.localeCompare(aVal);
    }

    const numA = Number(aVal);
    const numB = Number(bVal);
    return sortOrder === "asc" ? numA - numB : numB - numA;
  });

  // Apply pagination
  companies = companies.slice(offset, offset + limit);

  return { companies, total, hiddenForQuality, hiddenEntries, usdEstimateEntries };
}

// Get a single company by symbol
export async function getCompanyBySymbol(symbol: string): Promise<Company | null> {
  const jsonData = await loadJsonDataAsync();
  const row = jsonData.companies.find((c) => c.symbol === symbol);
  return row ? dbRowToCompany(row) : null;
}

// Get multiple companies by symbols (case-insensitive)
// Re-express a company's row as one of its other share classes: per-share
// fields scale by the price ratio; company-level figures and price-based
// ratios (PE, % to 52w high, growth) are unchanged by construction.
function asShareClass(company: Company, symbol: string, priceRatio: number): Company {
  const scale = (v: number | null) => (v == null ? null : v * priceRatio);
  return {
    ...company,
    symbol,
    price: scale(company.price),
    week52High: scale(company.week52High),
    ttmEPS: scale(company.ttmEPS),
    forwardEPS: scale(company.forwardEPS),
    forwardEPSNext: scale(company.forwardEPSNext),
    forwardEPSNext2: scale(company.forwardEPSNext2),
    epsAnnual: company.epsAnnual?.map((e) => ({ ...e, eps: e.eps * priceRatio })) ?? null,
  };
}

export async function getCompaniesBySymbols(symbols: string[]): Promise<Map<string, Company>> {
  const jsonData = await loadJsonDataAsync();
  const rowsBySymbol = new Map(jsonData.companies.map((row) => [row.symbol.toUpperCase(), row]));
  const aliases = jsonData.shareClassAliases ?? {};
  const result = new Map<string, Company>();
  for (const requested of new Set(symbols.map((s) => s.toUpperCase()))) {
    const row = rowsBySymbol.get(requested);
    if (row) {
      result.set(row.symbol, dbRowToCompany(row));
      continue;
    }
    // A share class the dedup dropped: answer from the kept sibling.
    const alias = aliases[requested];
    const keptRow = alias && rowsBySymbol.get(alias.symbol.toUpperCase());
    if (alias && keptRow) {
      result.set(requested, asShareClass(dbRowToCompany(keptRow), requested, alias.priceRatio));
    }
  }
  return result;
}

// Get last updated timestamp
export async function getLastUpdated(): Promise<string | null> {
  const jsonData = await loadJsonDataAsync();
  return jsonData.lastUpdated;
}

// Get all company symbols (for fetching quotes)
export async function getAllSymbols(): Promise<string[]> {
  const jsonData = await loadJsonDataAsync();
  return jsonData.companies.map((c) => c.symbol);
}

// Get distinct country values for the country filter dropdown
export async function getDistinctCountries(): Promise<string[]> {
  const jsonData = await loadJsonDataAsync();
  const countries = new Set(jsonData.companies.map((c) => c.country).filter(Boolean));
  return Array.from(countries).sort();
}

// Get distinct sector values for the sector filter dropdown
export async function getDistinctSectors(): Promise<string[]> {
  const jsonData = await loadJsonDataAsync();
  const sectors = new Set(jsonData.companies.map((c) => c.sector).filter((s): s is string => !!s));
  return Array.from(sectors).sort();
}

// Get distinct industry values for the industry filter dropdown
export async function getDistinctIndustries(): Promise<string[]> {
  const jsonData = await loadJsonDataAsync();
  const industries = new Set(jsonData.companies.map((c) => c.industry).filter((s): s is string => !!s));
  return Array.from(industries).sort();
}

// User-created presets are stored in a separate blob (PRESETS_BLOB_URL) in
// production, falling back to data/presets.json in dev. No in-memory cache —
// the file is tiny and freshness matters after a save.
interface PresetsFile {
  presets: PresetConfig[];
}

// Resolve the presets blob URL: explicit PRESETS_BLOB_URL wins; otherwise derive
// from BLOB_URL (same store, swap companies.json → presets.json) so the same
// blob token bootstraps both files without an extra env var.
function resolvePresetsBlobUrl(): string | null {
  if (process.env.PRESETS_BLOB_URL) return process.env.PRESETS_BLOB_URL;
  const companiesUrl = process.env.BLOB_URL;
  if (!companiesUrl) return null;
  return companiesUrl.replace(/companies\.json(?:\?.*)?$/, "presets.json");
}

export async function getUserPresets(): Promise<PresetConfig[]> {
  const blobUrl = resolvePresetsBlobUrl();
  if (blobUrl) {
    const response = await fetch(blobUrl, { cache: "no-store" });
    if (response.status === 404) return [];
    if (!response.ok) {
      throw new Error(`Failed to fetch presets blob: ${response.status}`);
    }
    const data = (await response.json()) as PresetsFile;
    return data.presets ?? [];
  }
  if (!fs.existsSync(presetsJsonPath)) return [];
  const raw = fs.readFileSync(presetsJsonPath, "utf-8");
  const data = JSON.parse(raw) as PresetsFile;
  return data.presets ?? [];
}

export async function writeUserPresets(presets: PresetConfig[]): Promise<void> {
  const payload: PresetsFile = { presets };
  const json = JSON.stringify(payload, null, 2);

  // Only write to blob when we can also read it back — otherwise local dev
  // (with only the write token set) would silently push test data into the
  // production blob and never see its own writes.
  const canReadBlob = resolvePresetsBlobUrl() !== null;
  if (process.env.BLOB_READ_WRITE_TOKEN && canReadBlob) {
    const { put } = await import("@vercel/blob");
    await put("presets.json", json, {
      access: "public",
      addRandomSuffix: false,
      allowOverwrite: true,
      // presets.json is overwritten on every save/delete and read on every page
      // load. The default Blob cache-control lets the CDN edge serve a stale
      // copy for many seconds after a write, which made just-deleted presets
      // reappear on a hard refresh (and drove users to delete repeatedly). 0
      // forces the edge to revalidate so reads reflect writes promptly. A brief
      // propagation window still exists; the client tombstone covers it.
      cacheControlMaxAge: 0,
      token: process.env.BLOB_READ_WRITE_TOKEN,
    });
    return;
  }

  const dir = path.dirname(presetsJsonPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(presetsJsonPath, json);
}

// User-submitted feature suggestions. Unlike presets (a single read-modify-write
// file), feedback can arrive from many visitors at once, so each submission is
// stored as its own append-only blob under feedback/ — no lost-update races, no
// locking. Public-safe fields are surfaced in-app via listPublicFeedback (the
// suggestion modal); full entries are read offline via scripts/read-feedback.ts.
// In dev (no blob token) they land in data/feedback/.
export interface FeedbackEntry {
  id: string;
  message: string;
  name: string | null;
  email: string | null;
  submittedAt: string;
  path: string | null;
  userAgent: string | null;
  country: string | null;
  // Owner's public reply to this suggestion, set via scripts/respond-feedback.ts
  // (there is no in-app UI for writing responses). Absent on entries predating
  // the field. Shown publicly alongside the suggestion.
  response?: string | null;
  respondedAt?: string | null;
}

// Public-safe projection of a suggestion: only fields we are willing to show to
// every visitor. Email and request metadata (path/UA/country/ip) are NEVER here.
// `response` is the owner's public reply (null until one is written).
export interface PublicFeedback {
  message: string;
  name: string | null;
  submittedAt: string;
  response: string | null;
  respondedAt: string | null;
}

const FEEDBACK_PREFIX = "feedback/";
const feedbackDir = path.join(process.cwd(), "data", "feedback");

// Build a chronologically-sortable, collision-free, unguessable object name:
// "<iso-stamp-with-safe-chars>-<uuid>.json". The UUID keeps the public blob URL
// from being enumerable even though the store itself is public.
function feedbackFileName(entry: FeedbackEntry): string {
  const safeStamp = entry.submittedAt.replace(/[:.]/g, "-");
  return `${safeStamp}-${entry.id}.json`;
}

export async function writeFeedback(entry: FeedbackEntry): Promise<void> {
  const json = JSON.stringify(entry, null, 2);
  const fileName = feedbackFileName(entry);

  if (process.env.BLOB_READ_WRITE_TOKEN) {
    const { put } = await import("@vercel/blob");
    await put(`${FEEDBACK_PREFIX}${fileName}`, json, {
      access: "public",
      addRandomSuffix: false,
      contentType: "application/json",
      token: process.env.BLOB_READ_WRITE_TOKEN,
    });
    return;
  }

  // Local dev fallback.
  if (!fs.existsSync(feedbackDir)) fs.mkdirSync(feedbackDir, { recursive: true });
  fs.writeFileSync(path.join(feedbackDir, fileName), json);
}

// Read all submissions, newest first. Used only by the offline reader script.
export async function listFeedback(): Promise<FeedbackEntry[]> {
  const entries: FeedbackEntry[] = [];

  if (process.env.BLOB_READ_WRITE_TOKEN) {
    const { list } = await import("@vercel/blob");
    let cursor: string | undefined;
    do {
      const res = await list({
        prefix: FEEDBACK_PREFIX,
        cursor,
        token: process.env.BLOB_READ_WRITE_TOKEN,
      });
      for (const blob of res.blobs) {
        if (!blob.pathname.endsWith(".json")) continue;
        const r = await fetch(blob.url, { cache: "no-store" });
        if (!r.ok) continue;
        entries.push((await r.json()) as FeedbackEntry);
      }
      cursor = res.hasMore ? res.cursor : undefined;
    } while (cursor);
  } else if (fs.existsSync(feedbackDir)) {
    for (const name of fs.readdirSync(feedbackDir)) {
      if (!name.endsWith(".json")) continue;
      const raw = fs.readFileSync(path.join(feedbackDir, name), "utf-8");
      entries.push(JSON.parse(raw) as FeedbackEntry);
    }
  }

  entries.sort((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1));
  return entries;
}

// Max suggestions surfaced on the public list. Keeps the payload bounded and,
// in blob mode, means we only fetch this many object bodies per refresh.
const PUBLIC_FEEDBACK_LIMIT = 100;
// Short in-memory cache so the public GET endpoint doesn't re-fetch every blob
// on each page view. Mirrors the companies-data cache pattern above.
const PUBLIC_FEEDBACK_TTL_MS = 60 * 1000;
let publicFeedbackCache: { at: number; data: PublicFeedback[] } | null = null;

// Read the newest suggestions as public-safe projections, newest first. Unlike
// listFeedback (offline script, reads everything), this caps to the newest N and
// only fetches those bodies — blob pathnames begin with a chronological stamp,
// so sorting pathnames descending surfaces the newest without reading content.
export async function listPublicFeedback(): Promise<PublicFeedback[]> {
  const now = Date.now();
  if (publicFeedbackCache && now - publicFeedbackCache.at < PUBLIC_FEEDBACK_TTL_MS) {
    return publicFeedbackCache.data;
  }

  const toPublic = (e: FeedbackEntry): PublicFeedback => ({
    message: e.message,
    name: e.name ?? null,
    submittedAt: e.submittedAt,
    response: e.response ?? null,
    respondedAt: e.respondedAt ?? null,
  });

  let data: PublicFeedback[] = [];

  if (process.env.BLOB_READ_WRITE_TOKEN) {
    const { list } = await import("@vercel/blob");
    const blobs: { pathname: string; url: string }[] = [];
    let cursor: string | undefined;
    do {
      const res = await list({
        prefix: FEEDBACK_PREFIX,
        cursor,
        token: process.env.BLOB_READ_WRITE_TOKEN,
      });
      for (const blob of res.blobs) {
        if (blob.pathname.endsWith(".json")) {
          blobs.push({ pathname: blob.pathname, url: blob.url });
        }
      }
      cursor = res.hasMore ? res.cursor : undefined;
    } while (cursor);

    blobs.sort((a, b) => (a.pathname < b.pathname ? 1 : -1));
    const newest = blobs.slice(0, PUBLIC_FEEDBACK_LIMIT);
    const fetched = await Promise.all(
      newest.map(async (b) => {
        const r = await fetch(b.url, { cache: "no-store" });
        if (!r.ok) return null;
        return toPublic((await r.json()) as FeedbackEntry);
      })
    );
    data = fetched.filter((e): e is PublicFeedback => e !== null);
  } else if (fs.existsSync(feedbackDir)) {
    const entries: FeedbackEntry[] = [];
    for (const name of fs.readdirSync(feedbackDir)) {
      if (!name.endsWith(".json")) continue;
      const raw = fs.readFileSync(path.join(feedbackDir, name), "utf-8");
      entries.push(JSON.parse(raw) as FeedbackEntry);
    }
    entries.sort((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1));
    data = entries.slice(0, PUBLIC_FEEDBACK_LIMIT).map(toPublic);
  }

  publicFeedbackCache = { at: now, data };
  return data;
}

// Delete a single suggestion by id (the blob/file name embeds it as the trailing
// "-<id>.json"). Returns true if something was deleted. Invalidates the public
// cache so the suggestion disappears from the in-app list within the request,
// not after the TTL. Safety valve for abusive submissions — there is no UI.
export async function deleteFeedback(id: string): Promise<boolean> {
  const suffix = `-${id}.json`;
  let deleted = false;

  if (process.env.BLOB_READ_WRITE_TOKEN) {
    const { list, del } = await import("@vercel/blob");
    let cursor: string | undefined;
    do {
      const res = await list({
        prefix: FEEDBACK_PREFIX,
        cursor,
        token: process.env.BLOB_READ_WRITE_TOKEN,
      });
      for (const blob of res.blobs) {
        if (blob.pathname.endsWith(suffix)) {
          await del(blob.url, { token: process.env.BLOB_READ_WRITE_TOKEN });
          deleted = true;
        }
      }
      cursor = res.hasMore ? res.cursor : undefined;
    } while (cursor);
  } else if (fs.existsSync(feedbackDir)) {
    for (const name of fs.readdirSync(feedbackDir)) {
      if (name.endsWith(suffix)) {
        fs.unlinkSync(path.join(feedbackDir, name));
        deleted = true;
      }
    }
  }

  if (deleted) publicFeedbackCache = null;
  return deleted;
}

// Set (or clear) the owner's public response on a suggestion, found by id (the
// blob/file name embeds it as the trailing "-<id>.json"). Passing null/empty
// clears the response. Rewrites the entry in place — same pathname, overwrite —
// so the public projection picks it up, and invalidates the public cache so the
// reply appears in-app within the request, not after the TTL. Returns true if a
// matching entry was updated. There is no in-app UI; scripts/respond-feedback.ts
// is the only writer.
export async function setFeedbackResponse(
  id: string,
  response: string | null
): Promise<boolean> {
  const suffix = `-${id}.json`;
  const trimmed = response?.trim() ? response.trim() : null;
  const respondedAt = trimmed ? new Date().toISOString() : null;
  let updated = false;

  if (process.env.BLOB_READ_WRITE_TOKEN) {
    const { list, put } = await import("@vercel/blob");
    let cursor: string | undefined;
    do {
      const res = await list({
        prefix: FEEDBACK_PREFIX,
        cursor,
        token: process.env.BLOB_READ_WRITE_TOKEN,
      });
      for (const blob of res.blobs) {
        if (!blob.pathname.endsWith(suffix)) continue;
        const r = await fetch(blob.url, { cache: "no-store" });
        if (!r.ok) continue;
        const entry = (await r.json()) as FeedbackEntry;
        entry.response = trimmed;
        entry.respondedAt = respondedAt;
        await put(blob.pathname, JSON.stringify(entry, null, 2), {
          access: "public",
          addRandomSuffix: false,
          allowOverwrite: true,
          contentType: "application/json",
          token: process.env.BLOB_READ_WRITE_TOKEN,
        });
        updated = true;
      }
      cursor = res.hasMore ? res.cursor : undefined;
    } while (cursor);
  } else if (fs.existsSync(feedbackDir)) {
    for (const name of fs.readdirSync(feedbackDir)) {
      if (!name.endsWith(suffix)) continue;
      const filePath = path.join(feedbackDir, name);
      const entry = JSON.parse(fs.readFileSync(filePath, "utf-8")) as FeedbackEntry;
      entry.response = trimmed;
      entry.respondedAt = respondedAt;
      fs.writeFileSync(filePath, JSON.stringify(entry, null, 2));
      updated = true;
    }
  }

  if (updated) publicFeedbackCache = null;
  return updated;
}
