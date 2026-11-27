/**
 * FMP Unified Scraper
 *
 * Fetches all company data from Financial Modeling Prep API:
 * - Global stock list (actively trading stocks with $1B+ market cap)
 * - Batch quotes (price, market cap, PE ratio, daily change)
 * - Batch profiles (name, country)
 * - Quarterly income statements (TTM revenue, earnings, operating margin)
 * - Ratios TTM (dividend yield)
 * - Financial growth (5Y revenue/EPS growth)
 * - Analyst estimates (forward PE)
 *
 * Usage:
 *   npm run scrape                        # Full scrape (all data)
 *   npm run scrape -- --only forward_pe   # Only update forward P/E
 *   npm run scrape -- --only quotes       # Only update price/market cap/daily change
 *   npm run scrape -- --only week_52_high # Only update 52-week high
 *   npm run scrape -- --only financials   # Only update revenue/earnings/margins/ratios
 *   npm run scrape -- --only growth       # Only update growth metrics
 *   npm run scrape -- --only pe_ratio     # Only update P/E ratio and TTM EPS
 *   npm run scrape -- --only new_symbols    # Fetch data for supplemental symbols not yet in JSON
 *   npm run scrape -- --only currency_fix  # Fix non-USD revenue/earnings/forward_eps → USD
 *   npm run scrape -- --only annual_revenue # Backfill/refresh 10Y annual revenue series
 *   npm run scrape -- --only annual_eps     # Backfill/refresh 10Y annual diluted-EPS series
 */

import axios from "axios";
import fs from "fs";
import path from "path";
import { put } from "@vercel/blob";
import { DatabaseCompany, ShareClassAlias } from "../lib/types";
import { detectDataQualityIssues, DATA_QUALITY_ISSUE_CODES } from "../lib/data-quality";

// Load from .env.local if present
const envPath = path.join(process.cwd(), ".env.local");
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, "utf-8");
  envContent.split("\n").forEach((line) => {
    const [key, ...valueParts] = line.split("=");
    if (key && valueParts.length > 0) {
      const value = valueParts.join("=").replace(/^["']|["']$/g, "");
      if (!process.env[key]) {
        process.env[key] = value;
      }
    }
  });
}

const FMP_API_KEY = process.env.FMP_API_KEY;
const BLOB_TOKEN = process.env.BLOB_READ_WRITE_TOKEN;
const BASE_URL = "https://financialmodelingprep.com/stable";

// Fetch USD exchange rates from open.er-api.com
// Returns map of currency code → units per 1 USD (e.g. JPY → 155.14)
async function fetchFXRates(): Promise<Map<string, number>> {
  console.log("Fetching FX rates...");
  const response = await axios.get<{ rates: Record<string, number> }>(
    "https://open.er-api.com/v6/latest/USD",
    { timeout: 15000 }
  );
  const rates = new Map<string, number>();
  for (const [currency, rate] of Object.entries(response.data.rates)) {
    rates.set(currency, rate);
  }
  console.log(`  Got ${rates.size} FX rates\n`);
  return rates;
}

// Convert an amount from a foreign currency to USD
function toUSD(amount: number, currency: string, fxRates: Map<string, number>): number {
  if (currency === "USD") return amount;
  const rate = fxRates.get(currency);
  if (!rate) {
    console.log(`  Warning: no FX rate for ${currency}, treating as USD`);
    return amount;
  }
  return amount / rate;
}

// Provenance of the forward-EPS figure: whether we took FMP's estimate as-is
// (already USD) or applied the FX conversion from the reporting currency.
type ForwardEpsBasis = "reported" | "usd";

// FMP's analyst-estimates endpoint is denominated inconsistently: for most
// foreign issuers epsAvg/revenueAvg arrive in the income-statement reporting
// currency, but for some US-listed ADRs (e.g. TSM) they arrive already in USD —
// and there is NO currency field on the estimates payload to tell them apart.
// Blindly applying toUSD() then over-divides the already-USD figure by the FX
// rate (e.g. TSM forward P/E ~830 instead of ~25).
//
// We infer the basis from the estimate's OWN revenueAvg (which shares the
// record's currency with epsAvg): compare it against trailing revenue in both
// the reported currency and USD. We override the default (convert) ONLY when the
// USD interpretation is plausible AND the reported-currency interpretation is
// impossible — an unambiguous signal, and only for currencies far enough from
// parity that the distortion is both material and detectable. Anything ambiguous
// keeps the safe default. We never alter the magnitude — only choose whether to
// divide by the published FX rate.
// Sectors where the revenueAvg cross-check is unreliable: banks/insurers report
// "revenue" as gross interest/premium income while analyst revenueAvg uses a net
// basis (and REITs report on yet another basis), so the income-statement-vs-
// estimate ratio is systematically skewed and would mis-trigger detection. We
// default these to safe conversion rather than risk a wrong unit decision.
const REVENUE_CROSS_CHECK_UNRELIABLE_SECTORS = new Set(["Financial Services", "Real Estate"]);

function resolveForwardEps(
  epsAvg: number,
  revenueAvg: number | null | undefined,
  reportedCurrency: string,
  localRevenueTTM: number | null,
  fxRates: Map<string, number>,
  sector: string | null | undefined
): { forwardEPS: number; basis: ForwardEpsBasis } {
  const converted = (): { forwardEPS: number; basis: ForwardEpsBasis } => ({
    forwardEPS: toUSD(epsAvg, reportedCurrency, fxRates),
    basis: "reported",
  });

  if (reportedCurrency === "USD") return converted();
  const rate = fxRates.get(reportedCurrency);
  if (!rate) return converted(); // toUSD already returns the value unchanged

  // Only attempt detection where the bug is both impactful and distinguishable,
  // and where "revenue" is a clean, comparable line item.
  const farFromParity = rate >= 3 || rate <= 1 / 3;
  if (
    !farFromParity ||
    REVENUE_CROSS_CHECK_UNRELIABLE_SECTORS.has(sector ?? "") ||
    !revenueAvg ||
    revenueAvg <= 0 ||
    !localRevenueTTM ||
    localRevenueTTM <= 0
  ) {
    return converted();
  }

  const usdRevenueTTM = localRevenueTTM / rate;
  const ratioIfReported = revenueAvg / localRevenueTTM; // ~0.3–6 if estimate is in reporting ccy
  const ratioIfUSD = revenueAvg / usdRevenueTTM;        // ~0.3–6 if estimate is already USD

  // Forward revenue vs trailing revenue: a generous band that covers growth and
  // decline but excludes a whole FX-factor of distortion.
  const SANE_LO = 0.3;
  const SANE_HI = 6;
  const reportedPlausible = ratioIfReported >= SANE_LO && ratioIfReported <= SANE_HI;
  const usdPlausible = ratioIfUSD >= SANE_LO && ratioIfUSD <= SANE_HI;

  if (usdPlausible && !reportedPlausible) {
    return { forwardEPS: epsAvg, basis: "usd" };
  }
  return converted();
}

interface ForwardEstimates {
  forwardPE: number | null;
  forwardEPS: number | null;
  forwardEPSDate: string | null;
  forwardEPSBasis: ForwardEpsBasis | null;
  forwardPENext: number | null;
  forwardEPSNext: number | null;
  forwardEPSNextDate: string | null;
  forwardPENext2: number | null;
  forwardEPSNext2: number | null;
  forwardEPSNext2Date: string | null;
}

// Turn the current/next/FY+2 estimates into USD forward EPS + P/E figures.
// The currency basis is resolved once per symbol — it's a property of the
// symbol's estimates feed, not of an individual fiscal year — preferring the
// current-FY record (its revenueAvg is closest to trailing revenue).
function computeForwardEstimates(
  pair: AnalystEstimatePair | null | undefined,
  price: number | null,
  reportedCurrency: string,
  localRevenueTTM: number | null,
  fxRates: Map<string, number>,
  sector: string | null | undefined
): ForwardEstimates {
  const out: ForwardEstimates = {
    forwardPE: null,
    forwardEPS: null,
    forwardEPSDate: null,
    forwardEPSBasis: null,
    forwardPENext: null,
    forwardEPSNext: null,
    forwardEPSNextDate: null,
    forwardPENext2: null,
    forwardEPSNext2: null,
    forwardEPSNext2Date: null,
  };
  if (!pair) return out;

  const usable = (est: FMPAnalystEstimate | null): est is FMPAnalystEstimate =>
    !!est && !!est.epsAvg && est.epsAvg > 0;
  const basisSource = [pair.current, pair.next, pair.next2].find(usable) ?? null;
  if (!basisSource) return out;

  const { basis } = resolveForwardEps(
    basisSource.epsAvg,
    basisSource.revenueAvg,
    reportedCurrency,
    localRevenueTTM,
    fxRates,
    sector
  );
  out.forwardEPSBasis = basis;
  const toUsdEps = (epsAvg: number): number =>
    basis === "usd" ? epsAvg : toUSD(epsAvg, reportedCurrency, fxRates);

  if (usable(pair.current)) {
    out.forwardEPS = toUsdEps(pair.current.epsAvg);
    out.forwardEPSDate = pair.current.date;
    if (price && out.forwardEPS > 0) {
      out.forwardPE = price / out.forwardEPS;
    }
  }
  if (usable(pair.next)) {
    out.forwardEPSNext = toUsdEps(pair.next.epsAvg);
    out.forwardEPSNextDate = pair.next.date;
    if (price && out.forwardEPSNext > 0) {
      out.forwardPENext = price / out.forwardEPSNext;
    }
  }
  if (usable(pair.next2)) {
    out.forwardEPSNext2 = toUsdEps(pair.next2.epsAvg);
    out.forwardEPSNext2Date = pair.next2.date;
    if (price && out.forwardEPSNext2 > 0) {
      out.forwardPENext2 = price / out.forwardEPSNext2;
    }
  }
  return out;
}

// Process one request at a time (no concurrency)
const CONCURRENT_REQUESTS = 1;

// Base delay between API requests (ms) to avoid hammering the API
const REQUEST_DELAY_MS = 100;

// Extra delay applied after hitting a rate limit (ms), decays over time
let rateLimitCooldownUntil = 0;

// OTC/missing symbols that the FMP company-screener endpoint doesn't return,
// but all other FMP data endpoints (quote, profile, income, ratios, growth, estimates) work for.
// Format: symbol, // #rank Name ($marketCap, Country)
const SUPPLEMENTAL_SYMBOLS: string[] = [
  // SKHY exception: the real NASDAQ ADR line (IPO'd 2026-07-10). quote+profile
  // resolve, but fundamentals endpoints all return [] for now, so this row ships
  // with null financials until FMP backfills. The screener returns the
  // when-issued SKHYV line instead (see EXCLUDED_SYMBOLS), so we add SKHY here
  // and drop SKHYV to avoid a duplicate, mis-tickered SK hynix row.
  "SKHY",     // SK hynix ($1289.3B, South Korea)
  "TCEHY",    // Tencent ($613.6B, China)
  "XIACF",    // Xiaomi ($125.0B, China)
  "GMBXF",    // Grupo México ($93.4B, Mexico)
  "MMC",      // Marsh & McLennan ($89.8B, US)
  "GLCNF",    // Glencore ($80.3B, Switzerland)
  "KBCSF",    // KBC ($60.3B, Belgium)
  "WMMVF",    // Walmex ($58.8B, Mexico)
  "NPSNY",    // Naspers ($43.8B, South Africa)
  "MLYBY",    // Maybank ($43.2B, Malaysia)
  "FNLPF",    // Fresnillo ($38.3B, Mexico)
  "GBTC",     // Grayscale Bitcoin Trust ($36.6B, US)
  "FI",       // Fiserv ($34.3B, US)
  "EXPGF",    // Experian ($31.6B, Ireland)
  "CBOE",     // Cboe Global Markets ($30.2B, US)
  "K",        // Kellanova ($29.0B, US)
  "BABWF",    // Intl Consolidated Airlines ($28.2B, Spain)
  "ICTEF",    // Intl Container Terminal ($27.8B, Philippines)
  "DIDIY",    // DiDi ($22.5B, China)
  "TNABY",    // Tenaga Nasional ($22.3B, Malaysia)
  "WXXWY",    // WuXi Biologics ($21.9B, China)
  "CYBR",     // CyberArk Software ($20.6B, Israel)
  "SVTMF",    // SM Investments ($16.7B, Philippines)
  "AHCHF",    // Anhui Conch Cement ($14.8B, China)
  "BF-A",     // Brown Forman ($14.1B, US)
  "BDOUY",    // BDO Unibank ($13.0B, Philippines)
  "PSHZF",    // Pershing Square Holdings ($12.8B, US)
  "MNHVF",    // Mowi ($12.8B, Norway)
  "SPHXF",    // SM Prime Holdings ($11.5B, Philippines)
  "DAY",      // Dayforce ($11.2B, US)
  "LKNCY",    // Luckin Coffee ($10.8B, China)
  "BPYPP",    // Brookfield Property Partners ($10.8B, Bermuda)
  "AYALY",    // Ayala Corporation ($10.5B, Philippines)
  "BPHLY",    // Bank of the Philippine Islands ($9.9B, Philippines)
  "FNMA",     // Fannie Mae ($9.4B, US)
  "CHBAY",    // Chiba Bank ($9.1B, Japan)
  "IPG",      // Interpublic Group ($9.0B, US)
  "LLYVA",    // Liberty Live Group ($9.0B, US)
  "FPS",      // Forgent Power Solutions ($7.9B, US)
  "CADE",     // Cadence Bancorp ($7.8B, US)
  "INFA",     // Informatica ($7.6B, US)
  "LNW",      // Light & Wonder ($7.0B, US)
  "SNV",      // Synovus ($6.9B, US)
  "ZK",       // Zeekr ($6.8B, China)
  "MRUS",     // Merus ($6.8B, Netherlands)
  "CBC",      // Central Bancompany ($6.1B, US)
  "CCCS",     // CCC Intelligent Solutions ($5.6B, US)
  "AYAAF",    // Ayala Land ($5.5B, Philippines)
  "MTPOY",    // Metrobank ($5.1B, Philippines)
  "FMCC",     // Freddie Mac ($4.7B, US)
  "FINN",     // First National of Nebraska ($4.6B, US)
  "ABZPY",    // Aboitiz Power ($4.5B, Philippines)
  "AKRO",     // Akero Therapeutics ($4.5B, US)
  "LBTYB",    // Liberty Global ($4.4B, UK)
  "NINOY",    // Nikon ($4.1B, Japan)
  "JBFCF",    // Jollibee ($4.0B, Philippines)
  "ALE",      // Allete ($3.9B, US)
  "GTMEY",    // Globe Telecom ($3.9B, Philippines)
  "GRP-UN",   // Granite REIT ($3.6B, Canada)
  "TCGL",     // TechCreate Group ($3.5B, Singapore)
  "YSS",      // York Space Systems ($3.3B, US)
  "PCH",      // PotlatchDeltic ($3.2B, US)
  "JOYY",     // JOYY ($3.2B, China)
  "REVG",     // REV Group ($3.1B, US)
  "MPW",      // Medical Properties Trust ($3.0B, US)
  "HPP",      // Hudson Pacific Properties ($2.8B, US)
  "ATHM",     // Autohome ($2.5B, China)
  "NZTCF",    // Spark New Zealand ($2.5B, NZ)
  "UVRBF",    // Universal Robina ($2.4B, Philippines)
  "SPNS",     // Sapiens ($2.4B, Israel)
  "ITCLY",    // Itaú CorpBanca ($2.4B, Chile)
  "MLCO",     // Melco Resorts ($2.4B, Hong Kong)
  "CIVI",     // Civitas Resources ($2.3B, US)
  "KYN",      // Kayne Anderson ($2.3B, US)
  "HI",       // Hillenbrand ($2.3B, US)
  "CASH",     // Pathward Financial ($2.1B, US)
  "AVDL",     // Avadel Pharmaceuticals ($2.1B, Ireland)
  "AXL",      // American Axle ($2.1B, US)
  "AVDX",     // AvidXchange ($2.1B, US)
  "HOUS",     // Anywhere Real Estate ($2.0B, US)
  "SCS",      // Steelcase ($1.9B, US)
  "DVAX",     // Dynavax Technologies ($1.8B, US)
  "CURLF",    // Curaleaf ($1.8B, US)
  "SHCO",     // Soho House ($1.8B, US)
  "JAMF",     // Jamf ($1.7B, US)
  "IAS",      // Integral Ad Science ($1.7B, US)
  "RAPT",     // RAPT Therapeutics ($1.7B, US)
  "VBTX",     // Veritex Holdings ($1.7B, US)
  "TSAT",     // Telesat ($1.5B, Canada)
  "NXRT",     // NexPoint Residential Trust ($1.5B, US)
  "MLNK",     // MeridianLink ($1.5B, US)
  "TIGR",     // UP Fintech / Tiger Brokers ($1.4B, China)
  "ATAI",     // atai Life Sciences ($1.4B, Germany)
  "IVA",      // Inventiva ($1.4B, France)
  "LMRI",     // Lumexa Imaging ($1.4B, US)
  "JKS",      // Jinko Solar ($1.4B, China)
  "BASE",     // Couchbase ($1.4B, US)
  "LUXE",     // LuxExperience ($1.3B, Germany)
  "TE",       // T1 Energy ($1.3B, US)
  "CDNL",     // Cardinal Infrastructure ($1.3B, US)
  "VMEO",     // Vimeo ($1.3B, US)
  "SOC",      // Sable Offshore ($1.3B, US)
  "NEO",      // NeoGenomics ($1.3B, US)
  "GHLD",     // Guild Mortgage ($1.2B, US)
  "THS",      // TreeHouse Foods ($1.2B, US)
  "HSII",     // Heidrick & Struggles ($1.2B, US)
  "BTGO",     // BitGo ($1.2B, US)
  "BFS",      // Saul Centers ($1.2B, US)
  "TIXT",     // Telus International ($1.2B, Canada)
  "DBVT",     // DBV Technologies ($1.2B, France)
  "GLOP-PA",  // GasLog ($1.2B, Greece)
  "PX",       // P10 ($1.2B, US)
  "IOVA",     // Iovance Biotherapeutics ($1.1B, US)
  "MRVI",     // Maravai LifeSciences ($1.1B, US)
  "JMIA",     // Jumia ($1.1B, Germany)
  "ODV",      // Osisko Development ($1.1B, Canada)
  "CMPX",     // Compass Therapeutics ($1.1B, US)
  "METC",     // Ramaco Resources ($1.1B, US)
  "GILT",     // Gilat Satellite Networks ($1.1B, Israel)
  "EVEX",     // Eve Air Mobility ($1.1B, US)
  "CVAC",     // Curevac ($1.0B, Germany)
  "SLI",      // Standard Lithium ($1.0B, Canada)
  "AKTS",     // Aktis Oncology ($1.0B, US)
  "UAMY",     // US Antimony ($1.0B, US)
  "SUPV",     // Grupo Supervielle ($1.0B, Argentina)
  "GROY",     // Gold Royalty Corp ($1.0B, Canada)
  "NBBK",     // NB Bancorp ($1.0B, US)
  "JBGS",     // JBG SMITH ($1.0B, US)
  "CDNA",     // CareDx ($1.0B, US)
];

// Symbols returned by the company-screener that we do NOT want in the dataset.
// SKHYV is SK hynix's when-issued NASDAQ line (zero volume, understated market
// cap); the real regular-way ADR is SKHY, added via SUPPLEMENTAL_SYMBOLS. Drop
// SKHYV so SK hynix appears once, under the correct ticker.
const EXCLUDED_SYMBOLS = new Set<string>([
  "SKHYV",    // SK hynix when-issued line — superseded by SKHY
]);

// FMP API response types
interface FMPScreenerResult {
  symbol: string;
  companyName: string;
  marketCap: number;
  price: number;
  volume: number;
  exchange: string;
  country: string;
}

interface FMPQuote {
  symbol: string;
  name: string;
  price: number;
  changePercentage: number;
  marketCap: number;
  yearHigh?: number;
}

interface FMPProfile {
  symbol: string;
  companyName: string;
  country: string;
  sector: string;
  industry: string;
  price: number;
}

interface FMPIncomeStatement {
  symbol: string;
  date: string;
  period: string;
  revenue: number;
  netIncome: number;
  operatingIncome: number;
  eps: number;
  epsDiluted: number;
  reportedCurrency: string;
}

interface FMPRatiosTTM {
  symbol: string;
  priceToEarningsRatioTTM: number | null;
  dividendYieldTTM: number | null;
}

interface FMPFinancialGrowth {
  symbol: string;
  fiveYRevenueGrowthPerShare: number | null;
  fiveYNetIncomeGrowthPerShare: number | null;
  threeYRevenueGrowthPerShare: number | null;
  threeYNetIncomeGrowthPerShare: number | null;
}

interface FMPAnalystEstimate {
  symbol: string;
  date: string;
  epsAvg: number;
  // Same currency as epsAvg within a record; used to infer the estimate's
  // currency basis (see resolveForwardEps).
  revenueAvg?: number;
}

// The estimate records we keep per symbol: the fiscal year currently in
// progress (blends reported quarters with projections) and the two after it
// (pure projections). Any can be null when FMP doesn't publish it.
interface AnalystEstimatePair {
  current: FMPAnalystEstimate | null;
  next: FMPAnalystEstimate | null;
  next2: FMPAnalystEstimate | null;
}

interface FMPCashFlowStatement {
  symbol: string;
  date: string;
  period: string;
  freeCashFlow: number;
  reportedCurrency: string;
}

interface FMPBalanceSheet {
  symbol: string;
  date: string;
  period: string;
  netDebt: number | null;
  reportedCurrency: string;
}

// Accumulated company data
interface CompanyData {
  symbol: string;
  name: string;
  country: string;
  sector: string;
  industry: string;
  marketCap: number | null;
  price: number | null;
  week52High: number | null;
  dailyChangePercent: number | null;
  peRatio: number | null;
  ttmEPS: number | null;
  earnings: number | null;
  revenue: number | null;
  operatingMargin: number | null;
  dividendPercent: number | null;
  forwardPE: number | null;
  forwardEPS: number | null;
  forwardEPSDate: string | null;
  forwardEPSBasis: ForwardEpsBasis | null;
  forwardPENext: number | null;
  forwardEPSNext: number | null;
  forwardEPSNextDate: string | null;
  forwardPENext2: number | null;
  forwardEPSNext2: number | null;
  forwardEPSNext2Date: string | null;
  revenueGrowth5Y: number | null;
  revenueGrowth3Y: number | null;
  epsGrowth5Y: number | null;
  epsGrowth3Y: number | null;
  revenueAnnual: { year: number; revenue: number }[] | null;
  epsAnnual: { year: number; eps: number }[] | null;
  freeCashFlow: number | null;
  netDebt: number | null;
}

// Convert total 5-year growth to CAGR
function totalGrowthToCAGR(totalGrowth: number): number {
  if (totalGrowth <= -1) {
    return -1;
  }
  return Math.pow(1 + totalGrowth, 1 / 5) - 1;
}

// Convert total 3-year growth to CAGR
function totalGrowthToCAGR3Y(totalGrowth: number): number {
  if (totalGrowth <= -1) {
    return -1;
  }
  return Math.pow(1 + totalGrowth, 1 / 3) - 1;
}

// Build per-year revenue series in USD from annual income statements.
// Returns newest-first (matches FMP order). Null if fewer than 2 valid years.
function buildRevenueAnnual(
  statements: FMPIncomeStatement[],
  reportedCurrency: string,
  fxRates: Map<string, number>
): { year: number; revenue: number }[] | null {
  const series: { year: number; revenue: number }[] = [];
  for (const s of statements) {
    if (!s.revenue || s.revenue <= 0 || !s.date) continue;
    const year = parseInt(s.date.substring(0, 4), 10);
    if (!Number.isFinite(year)) continue;
    series.push({
      year,
      revenue: toUSD(s.revenue, reportedCurrency, fxRates),
    });
  }
  return series.length >= 2 ? series : null;
}

// Per-year diluted-EPS series in reported currency from annual income
// statements. Newest-first. Null if < 2 valid years. Negative EPS (loss
// years) are kept — the sparkline renders them below a zero baseline.
function buildEpsAnnual(
  statements: FMPIncomeStatement[]
): { year: number; eps: number }[] | null {
  const series: { year: number; eps: number }[] = [];
  for (const s of statements) {
    const raw = typeof s.epsDiluted === "number" && s.epsDiluted !== 0 ? s.epsDiluted : s.eps;
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
    if (!s.date) continue;
    const year = parseInt(s.date.substring(0, 4), 10);
    if (!Number.isFinite(year)) continue;
    series.push({ year, eps: raw });
  }
  return series.length >= 2 ? series : null;
}

// A genuine trailing-twelve-months aggregate requires four *consecutive*
// quarterly statements. FMP doesn't always provide them: newly-listed or
// spun-off issuers may have fewer than four quarters, and many UK/EU/AU/ZA
// issuers report *semi-annually* — FMP returns four half-year statements that a
// naive "sum the last four" treats as ~24 months (≈2× revenue/earnings/FCF).
// We validate the span between the earliest and latest period-end dates: four
// consecutive quarter-ends span ~273 days; a missing intermediate quarter
// pushes it to ~365; four semi-annual periods span ~549. Accept only the tight
// band around three real quarter-gaps.
const TTM_MIN_SPAN_DAYS = 250;
const TTM_MAX_SPAN_DAYS = 330;

function hasValidTtmQuarters(statements: { date: string }[]): boolean {
  if (statements.length !== 4) return false;
  const times = statements
    .map((s) => (s.date ? new Date(s.date).getTime() : NaN))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);
  if (times.length !== 4) return false;
  const spanDays = (times[3] - times[0]) / 86_400_000;
  return spanDays >= TTM_MIN_SPAN_DAYS && spanDays <= TTM_MAX_SPAN_DAYS;
}

// Revenue / earnings / operating margin in USD, preferring a validated TTM (sum
// of four consecutive quarters per hasValidTtmQuarters). When the quarterly data
// isn't a clean TTM, fall back to the most recent *annual* statement — the same
// full-year figure the revenue sparkline already shows — instead of reporting a
// partial (understated) or semi-annual (≈2× overstated) "TTM". `localRevenue` is
// the revenue in `currency` (the reporting currency of the chosen figures), used
// downstream for the forward-EPS FX-basis heuristic.
interface IncomeFigures {
  revenueUSD: number | null;
  earningsUSD: number | null;
  operatingMargin: number | null;
  localRevenue: number | null;
  currency: string;
  source: "ttm" | "annual" | null;
}

function computeIncome(
  incomeResult: { statements: FMPIncomeStatement[]; reportedCurrency: string } | undefined,
  annualResult: { statements: FMPIncomeStatement[]; reportedCurrency: string } | undefined,
  fxRates: Map<string, number>
): IncomeFigures {
  const fromStatements = (
    revenue: number,
    netIncome: number,
    operatingIncome: number,
    currency: string,
    source: "ttm" | "annual"
  ): IncomeFigures => ({
    revenueUSD: revenue > 0 ? toUSD(revenue, currency, fxRates) : null,
    earningsUSD: netIncome !== 0 ? toUSD(netIncome, currency, fxRates) : null,
    operatingMargin: revenue > 0 ? operatingIncome / revenue : null,
    localRevenue: revenue > 0 ? revenue : null,
    currency,
    source,
  });

  // Preferred: validated trailing-twelve-months from four consecutive quarters.
  if (incomeResult && hasValidTtmQuarters(incomeResult.statements)) {
    const stmts = incomeResult.statements;
    return fromStatements(
      stmts.reduce((s, q) => s + (q.revenue || 0), 0),
      stmts.reduce((s, q) => s + (q.netIncome || 0), 0),
      stmts.reduce((s, q) => s + (q.operatingIncome || 0), 0),
      incomeResult.reportedCurrency,
      "ttm"
    );
  }

  // Fallback: most recent full fiscal year (matches the revenue sparkline's
  // first bar). Annual statements are newest-first.
  if (annualResult && annualResult.statements.length > 0) {
    const latest =
      annualResult.statements.find((s) => s.revenue && s.revenue > 0) ||
      annualResult.statements[0];
    return fromStatements(
      latest.revenue || 0,
      latest.netIncome || 0,
      latest.operatingIncome || 0,
      annualResult.reportedCurrency,
      "annual"
    );
  }

  return {
    revenueUSD: null,
    earningsUSD: null,
    operatingMargin: null,
    localRevenue: null,
    currency: incomeResult?.reportedCurrency || annualResult?.reportedCurrency || "USD",
    source: null,
  };
}

// Sleep utility
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The screener is a single request the whole run depends on, so retry transient
// failures (e.g. a one-off 60s timeout) with a longer backoff than per-symbol fetches.
async function getScreenerPageWithRetry(url: string, page: number, maxRetries: number = 5) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await axios.get<any[]>(url, { timeout: 60000 });
    } catch (error: any) {
      if (!isTransientError(error) || attempt >= maxRetries - 1) throw error;
      const backoffMs = Math.min(5000 * Math.pow(2, attempt), 60000);
      const reason = error.code || `HTTP ${error.response?.status}`;
      console.log(`  ${reason} on screener page ${page}, waiting ${backoffMs / 1000}s (attempt ${attempt + 1}/${maxRetries})...`);
      await sleep(backoffMs);
    }
  }
}

// Fetch global stock symbols from company-screener endpoint ($1B+ market cap)
async function fetchGlobalStocks(): Promise<string[]> {
  console.log("Fetching global stock list from company-screener...");

  const allSymbols: string[] = [];
  let page = 0;
  const limit = 10000;

  while (true) {
    const url = `${BASE_URL}/company-screener?marketCapMoreThan=1000000000&isActivelyTrading=true&isEtf=false&isFund=false&limit=${limit}&page=${page}&apikey=${FMP_API_KEY}`;
    const response = await getScreenerPageWithRetry(url, page);

    if (!response.data || !Array.isArray(response.data) || response.data.length === 0) {
      break;
    }

    const symbols = response.data
      .map((stock: any) => stock.symbol)
      .filter((s: string) => !EXCLUDED_SYMBOLS.has(s));
    allSymbols.push(...symbols);
    console.log(`  Page ${page}: fetched ${symbols.length} symbols (total: ${allSymbols.length})`);

    if (response.data.length < limit) {
      break; // Last page
    }
    page++;
  }

  if (allSymbols.length === 0) {
    throw new Error("Failed to fetch stock list from company-screener");
  }

  console.log(`Found ${allSymbols.length} global stocks from company-screener endpoint`);

  // Append supplemental OTC/missing symbols not returned by the screener
  const screenerSet = new Set(allSymbols);
  const added = SUPPLEMENTAL_SYMBOLS.filter(s => !screenerSet.has(s));
  allSymbols.push(...added);
  console.log(`Added ${added.length} supplemental symbols (total: ${allSymbols.length})`);

  return allSymbols;
}

// Fetch single quote
async function fetchQuote(symbol: string): Promise<FMPQuote | null> {
  const url = `${BASE_URL}/quote?symbol=${symbol}&apikey=${FMP_API_KEY}`;
  const response = await axios.get<FMPQuote[]>(url, { timeout: 10000 });

  if (response.data && Array.isArray(response.data) && response.data.length > 0) {
    return response.data[0];
  }
  return null;
}

// Fetch quotes for all symbols (one at a time with concurrency)
async function fetchBatchQuotes(symbols: string[]): Promise<Map<string, FMPQuote>> {
  console.log(`Fetching quotes for ${symbols.length} symbols...`);
  return processSymbolsBatch(symbols, fetchQuote, "Quotes") as Promise<Map<string, FMPQuote>>;
}

// Fetch single profile
async function fetchProfile(symbol: string): Promise<FMPProfile | null> {
  const url = `${BASE_URL}/profile?symbol=${symbol}&apikey=${FMP_API_KEY}`;
  const response = await axios.get<FMPProfile[]>(url, { timeout: 10000 });

  if (response.data && Array.isArray(response.data) && response.data.length > 0) {
    return response.data[0];
  }
  return null;
}

// Fetch profiles for all symbols (one at a time with concurrency)
async function fetchBatchProfiles(symbols: string[]): Promise<Map<string, FMPProfile>> {
  console.log(`Fetching profiles for ${symbols.length} symbols...`);
  return processSymbolsBatch(symbols, fetchProfile, "Profiles") as Promise<Map<string, FMPProfile>>;
}

// Fetch quarterly income statements for a symbol (returns last 4 quarters + reportedCurrency)
async function fetchQuarterlyIncome(symbol: string): Promise<{ statements: FMPIncomeStatement[]; reportedCurrency: string } | null> {
  const url = `${BASE_URL}/income-statement?symbol=${symbol}&period=quarter&limit=4&apikey=${FMP_API_KEY}`;
  const response = await axios.get<FMPIncomeStatement[]>(url, { timeout: 10000 });

  if (response.data && Array.isArray(response.data) && response.data.length > 0) {
    const reportedCurrency = response.data[0].reportedCurrency || "USD";
    return { statements: response.data, reportedCurrency };
  }
  return null;
}

// Fetch annual income statements for a symbol (returns last 10 fiscal years + reportedCurrency)
async function fetchAnnualIncome(symbol: string): Promise<{ statements: FMPIncomeStatement[]; reportedCurrency: string } | null> {
  const url = `${BASE_URL}/income-statement?symbol=${symbol}&period=annual&limit=10&apikey=${FMP_API_KEY}`;
  const response = await axios.get<FMPIncomeStatement[]>(url, { timeout: 10000 });

  if (response.data && Array.isArray(response.data) && response.data.length > 0) {
    const reportedCurrency = response.data[0].reportedCurrency || "USD";
    return { statements: response.data, reportedCurrency };
  }
  return null;
}

// Fetch ratios TTM for a symbol
async function fetchRatiosTTM(symbol: string): Promise<FMPRatiosTTM | null> {
  const url = `${BASE_URL}/ratios-ttm?symbol=${symbol}&apikey=${FMP_API_KEY}`;
  const response = await axios.get<FMPRatiosTTM[]>(url, { timeout: 10000 });

  if (response.data && Array.isArray(response.data) && response.data.length > 0) {
    return response.data[0];
  }
  return null;
}

// Fetch financial growth for a symbol
async function fetchFinancialGrowth(symbol: string): Promise<FMPFinancialGrowth | null> {
  const url = `${BASE_URL}/financial-growth?symbol=${symbol}&apikey=${FMP_API_KEY}`;
  const response = await axios.get<FMPFinancialGrowth[]>(url, { timeout: 10000 });

  if (response.data && Array.isArray(response.data) && response.data.length > 0) {
    return response.data[0];
  }
  return null;
}

// Fetch analyst estimates for a symbol: the ongoing fiscal year and the one
// after it. "Ongoing" is the first FY whose end date is still in the future —
// even if it ends soon — so the current/next split stays consistent across
// companies with different fiscal calendars.
async function fetchAnalystEstimates(symbol: string): Promise<AnalystEstimatePair | null> {
  const url = `${BASE_URL}/analyst-estimates?symbol=${symbol}&period=annual&apikey=${FMP_API_KEY}`;
  const response = await axios.get<FMPAnalystEstimate[]>(url, { timeout: 10000 });

  if (response.data && Array.isArray(response.data) && response.data.length > 0) {
    const now = new Date();

    // Sort by date ascending to get earliest first
    const sorted = [...response.data].sort(
      (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()
    );

    let currentIndex = sorted.findIndex((est) => new Date(est.date) >= now);
    if (currentIndex === -1) {
      // All published FYs already ended; keep the furthest out as "current"
      // rather than dropping the symbol's forward data entirely.
      currentIndex = sorted.length - 1;
    }

    return {
      current: sorted[currentIndex] ?? null,
      next: sorted[currentIndex + 1] ?? null,
      next2: sorted[currentIndex + 2] ?? null,
    };
  }
  return null;
}

// Fetch quarterly cash-flow statements for a symbol (returns last 4 quarters + reportedCurrency)
async function fetchQuarterlyCashFlow(symbol: string): Promise<{ statements: FMPCashFlowStatement[]; reportedCurrency: string } | null> {
  const url = `${BASE_URL}/cash-flow-statement?symbol=${symbol}&period=quarter&limit=4&apikey=${FMP_API_KEY}`;
  const response = await axios.get<FMPCashFlowStatement[]>(url, { timeout: 10000 });

  if (response.data && Array.isArray(response.data) && response.data.length > 0) {
    const reportedCurrency = response.data[0].reportedCurrency || "USD";
    return { statements: response.data, reportedCurrency };
  }
  return null;
}

// Fetch annual cash-flow statements for a symbol (last 10 fiscal years +
// reportedCurrency). Used only as a fallback for issuers whose quarterly series
// isn't a clean TTM (semi-annual reporters, short-history listings) — see
// computeCashDebt — so it's fetched for just those symbols, not the whole universe.
async function fetchAnnualCashFlow(symbol: string): Promise<{ statements: FMPCashFlowStatement[]; reportedCurrency: string } | null> {
  const url = `${BASE_URL}/cash-flow-statement?symbol=${symbol}&period=annual&limit=10&apikey=${FMP_API_KEY}`;
  const response = await axios.get<FMPCashFlowStatement[]>(url, { timeout: 10000 });

  if (response.data && Array.isArray(response.data) && response.data.length > 0) {
    const reportedCurrency = response.data[0].reportedCurrency || "USD";
    return { statements: response.data, reportedCurrency };
  }
  return null;
}

// Fetch latest balance sheet for a symbol (single most recent quarter)
async function fetchLatestBalanceSheet(symbol: string): Promise<{ statement: FMPBalanceSheet; reportedCurrency: string } | null> {
  const url = `${BASE_URL}/balance-sheet-statement?symbol=${symbol}&period=quarter&limit=1&apikey=${FMP_API_KEY}`;
  const response = await axios.get<FMPBalanceSheet[]>(url, { timeout: 10000 });

  if (response.data && Array.isArray(response.data) && response.data.length > 0) {
    const statement = response.data[0];
    const reportedCurrency = statement.reportedCurrency || "USD";
    return { statement, reportedCurrency };
  }
  return null;
}

// Shared helper: compute TTM FCF (USD) and net debt (USD) from raw FMP responses.
// Returns { freeCashFlow, netDebt }; either field is null when data is missing.
function computeCashDebt(
  cfResult: { statements: FMPCashFlowStatement[]; reportedCurrency: string } | undefined,
  bsResult: { statement: FMPBalanceSheet; reportedCurrency: string } | undefined,
  fxRates: Map<string, number>,
  annualCfResult?: { statements: FMPCashFlowStatement[]; reportedCurrency: string } | undefined
): { freeCashFlow: number | null; netDebt: number | null } {
  // Prefer a validated TTM (four consecutive quarters, same guard as income);
  // otherwise fall back to the most recent full fiscal year — the same basis
  // computeIncome uses for revenue/earnings. Semi-annual reporters return four
  // half-year statements (≈2× FCF) and newly listed issuers fewer than four; for
  // them the annual figure is the only honest number. annualCfResult is fetched
  // only for symbols that fail the quarterly TTM check (see the callers), so the
  // fallback adds API calls only where it's actually needed.
  let freeCashFlow: number | null = null;
  if (cfResult && hasValidTtmQuarters(cfResult.statements)) {
    const fcfSum = cfResult.statements.reduce((sum, q) => sum + (q.freeCashFlow || 0), 0);
    if (fcfSum !== 0) {
      freeCashFlow = toUSD(fcfSum, cfResult.reportedCurrency, fxRates);
    }
  } else if (annualCfResult && annualCfResult.statements.length > 0) {
    // Most recent fiscal year with a usable FCF (FCF may legitimately be
    // negative for cash-burning companies, so we can't filter on > 0 — only
    // skip zero/missing). Annual statements are newest-first.
    const latest =
      annualCfResult.statements.find(
        (s) => typeof s.freeCashFlow === "number" && Number.isFinite(s.freeCashFlow) && s.freeCashFlow !== 0
      ) || annualCfResult.statements[0];
    if (typeof latest.freeCashFlow === "number" && Number.isFinite(latest.freeCashFlow) && latest.freeCashFlow !== 0) {
      freeCashFlow = toUSD(latest.freeCashFlow, annualCfResult.reportedCurrency, fxRates);
    }
  }

  let netDebt: number | null = null;
  if (bsResult && bsResult.statement.netDebt !== null && bsResult.statement.netDebt !== undefined) {
    netDebt = toUSD(bsResult.statement.netDebt, bsResult.reportedCurrency, fxRates);
  }

  return { freeCashFlow, netDebt };
}

// Check if an error is transient and worth retrying
function isTransientError(error: any): boolean {
  const status = error.response?.status;
  if (status === 429) return true;
  if (status && status >= 500) return true;
  const code = error.code || '';
  return ['ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN'].includes(code);
}

// Fetch single symbol with retry on transient errors
async function fetchWithRetry(
  symbol: string,
  fetchFn: (symbol: string) => Promise<any>,
  maxRetries: number = 5
): Promise<{ symbol: string; data: any }> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      // Wait for any active rate limit cooldown
      const now = Date.now();
      if (rateLimitCooldownUntil > now) {
        await sleep(rateLimitCooldownUntil - now);
      }

      const data = await fetchFn(symbol);
      return { symbol, data };
    } catch (error: any) {
      const status = error.response?.status;

      if (isTransientError(error) && attempt < maxRetries - 1) {
        const backoffMs = Math.min(1000 * Math.pow(2, attempt), 30000);
        const reason = status === 429 ? 'rate limited' : (error.code || `HTTP ${status}`);
        console.log(`  ${reason} on ${symbol}, waiting ${backoffMs / 1000}s (attempt ${attempt + 1}/${maxRetries})...`);

        // On rate limit, also set a global cooldown so the next symbols wait too
        if (status === 429) {
          rateLimitCooldownUntil = Date.now() + backoffMs;
        }

        await sleep(backoffMs);
        continue;
      }

      // Non-retryable or exhausted retries — return null data instead of crashing
      const errorMsg = status ? `HTTP ${status}` : (error.code || error.message || 'unknown');
      console.log(`  Skipping ${symbol}: ${errorMsg}`);
      return { symbol, data: null };
    }
  }
  return { symbol, data: null };
}

// Process symbols with concurrent requests and automatic retries
async function processSymbolsBatch(
  symbols: string[],
  fetchFn: (symbol: string) => Promise<any>,
  description: string
): Promise<Map<string, any>> {
  const results = new Map<string, any>();
  let processed = 0;
  let successCount = 0;

  // Process in batches of CONCURRENT_REQUESTS
  for (let i = 0; i < symbols.length; i += CONCURRENT_REQUESTS) {
    const batch = symbols.slice(i, i + CONCURRENT_REQUESTS);

    // Fetch all symbols in batch concurrently (each with its own retry logic)
    const batchResults = await Promise.all(
      batch.map(symbol => fetchWithRetry(symbol, fetchFn))
    );

    // Collect results
    for (const result of batchResults) {
      if (result.data) {
        results.set(result.symbol, result.data);
        successCount++;
      }
      processed++;
    }

    // Progress update every 100 symbols
    if (processed % 100 < CONCURRENT_REQUESTS || i + CONCURRENT_REQUESTS >= symbols.length) {
      const elapsed = Math.round((Date.now() - globalStartTime) / 1000 / 60);
      console.log(
        `  ${description}: ${processed}/${symbols.length} (${Math.round((processed / symbols.length) * 100)}%) - success: ${successCount} - ${elapsed}m elapsed`
      );
    }

    // Base delay between requests to avoid hammering the API
    if (i + CONCURRENT_REQUESTS < symbols.length) {
      await sleep(REQUEST_DELAY_MS);
    }
  }

  return results;
}

// Deduplicate symbols by company name, keeping the highest market cap symbol
// per name. Dual-class companies (GOOG/GOOGL, BRK-A/BRK-B) often report
// near-identical market caps, so the kept class flips between runs; each
// dropped symbol is therefore returned as an alias of the kept one so the
// lookup API can still answer for it (see ShareClassAlias).
function deduplicateByName(
  symbols: string[],
  quotes: Map<string, FMPQuote>,
  profiles: Map<string, FMPProfile>
): { symbols: string[]; aliases: Record<string, ShareClassAlias> } {
  // Normalize company name for grouping: lowercase, strip suffixes like "Inc", "Corp", "Ltd", etc.
  function normalizeName(name: string): string {
    return name
      .toLowerCase()
      .replace(/[,.]|'s\b/g, "")
      .replace(/\b(inc|corp|corporation|ltd|limited|plc|sa|se|nv|ag|co|group|holdings|holding|class [a-z])\b/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  // Group symbols by normalized name
  const nameGroups = new Map<string, string[]>();
  for (const symbol of symbols) {
    const profile = profiles.get(symbol);
    const quote = quotes.get(symbol);
    const rawName = profile?.companyName || quote?.name || symbol;
    const normalized = normalizeName(rawName);
    const group = nameGroups.get(normalized) || [];
    group.push(symbol);
    nameGroups.set(normalized, group);
  }

  // For groups with multiple symbols, keep only the one with highest market cap
  const kept = new Set<string>();
  const removed: string[] = [];
  const aliases: Record<string, ShareClassAlias> = {};
  for (const [name, group] of nameGroups) {
    if (group.length === 1) {
      kept.add(group[0]);
      continue;
    }
    // Sort by market cap descending, pick the winner
    group.sort((a, b) => (quotes.get(b)?.marketCap || 0) - (quotes.get(a)?.marketCap || 0));
    kept.add(group[0]);
    const keptPrice = quotes.get(group[0])?.price;
    for (let i = 1; i < group.length; i++) {
      removed.push(group[i]);
      const droppedPrice = quotes.get(group[i])?.price;
      if (keptPrice && keptPrice > 0 && droppedPrice && droppedPrice > 0) {
        aliases[group[i]] = { symbol: group[0], priceRatio: droppedPrice / keptPrice };
      }
    }
    console.log(`  Dedup: keeping ${group[0]} for "${name}" (dropped: ${group.slice(1).join(", ")})`);
  }

  return { symbols: symbols.filter(s => kept.has(s)), aliases };
}

// Global start time for elapsed time tracking
let globalStartTime = Date.now();

// Main scraper function
async function runFMPScraper(): Promise<{
  companies: DatabaseCompany[];
  lastUpdated: string;
  shareClassAliases: Record<string, ShareClassAlias>;
}> {
  console.log("\n========================================");
  console.log("  FMP Unified Scraper");
  console.log("========================================\n");

  globalStartTime = Date.now();
  const startTime = Date.now();

  // Step 1: Get global stock list
  const allSymbols = await fetchGlobalStocks();

  console.log(`Processing ${allSymbols.length} symbols with ${CONCURRENT_REQUESTS} concurrent requests\n`);

  // Step 2: Fetch batch quotes
  const quotes = await fetchBatchQuotes(allSymbols);
  console.log(`  Got quotes for ${quotes.size} symbols\n`);

  // Filter to symbols that have valid quotes and market cap
  const validSymbols = allSymbols.filter((s) => {
    const quote = quotes.get(s);
    return quote && quote.marketCap && quote.marketCap >= 1_000_000_000;
  });
  console.log(`Valid symbols after quote filter: ${validSymbols.length}\n`);

  // Step 3: Fetch batch profiles
  const profiles = await fetchBatchProfiles(validSymbols);
  console.log(`  Got profiles for ${profiles.size} symbols\n`);

  // Step 3.5: Deduplicate symbols by company name (keep highest market cap)
  const { symbols: dedupedSymbols, aliases: dedupAliases } = deduplicateByName(validSymbols, quotes, profiles);
  console.log(`Symbols after dedup: ${dedupedSymbols.length} (removed ${validSymbols.length - dedupedSymbols.length})\n`);

  // Step 4: Fetch FX rates for currency conversion
  const fxRates = await fetchFXRates();

  // Step 5: Fetch individual data (income statements, ratios, growth, estimates)
  console.log("Fetching quarterly income statements...");
  const incomeStatements = await processSymbolsBatch(dedupedSymbols, fetchQuarterlyIncome, "Income statements");
  console.log(`  Got income statements for ${incomeStatements.size} symbols\n`);

  console.log("Fetching annual income statements (10 years)...");
  const annualIncome = await processSymbolsBatch(dedupedSymbols, fetchAnnualIncome, "Annual income");
  console.log(`  Got annual income for ${annualIncome.size} symbols\n`);

  console.log("Fetching ratios TTM...");
  const ratios = await processSymbolsBatch(dedupedSymbols, fetchRatiosTTM, "Ratios TTM");
  console.log(`  Got ratios for ${ratios.size} symbols\n`);

  console.log("Fetching financial growth...");
  const growth = await processSymbolsBatch(dedupedSymbols, fetchFinancialGrowth, "Financial growth");
  console.log(`  Got growth data for ${growth.size} symbols\n`);

  console.log("Fetching analyst estimates...");
  const estimates = await processSymbolsBatch(dedupedSymbols, fetchAnalystEstimates, "Analyst estimates");
  console.log(`  Got estimates for ${estimates.size} symbols\n`);

  console.log("Fetching quarterly cash-flow statements...");
  const cashFlows = await processSymbolsBatch(dedupedSymbols, fetchQuarterlyCashFlow, "Cash flow");
  console.log(`  Got cash flow for ${cashFlows.size} symbols\n`);

  // Annual cash-flow fallback — only for symbols whose quarterly series isn't a
  // clean TTM (semi-annual reporters, short-history listings). For everyone else
  // the quarterly sum is correct, so we skip the extra fetch.
  const symbolsNeedingAnnualCf = dedupedSymbols.filter((symbol) => {
    const cf = cashFlows.get(symbol) as { statements: FMPCashFlowStatement[] } | undefined;
    return !cf || !hasValidTtmQuarters(cf.statements);
  });
  console.log(`Fetching annual cash-flow statements (FCF fallback for ${symbolsNeedingAnnualCf.length} non-quarterly reporters)...`);
  const annualCashFlows = await processSymbolsBatch(symbolsNeedingAnnualCf, fetchAnnualCashFlow, "Annual cash flow");
  console.log(`  Got annual cash flow for ${annualCashFlows.size} symbols\n`);

  console.log("Fetching latest balance sheets...");
  const balanceSheets = await processSymbolsBatch(dedupedSymbols, fetchLatestBalanceSheet, "Balance sheet");
  console.log(`  Got balance sheets for ${balanceSheets.size} symbols\n`);

  // Step 6: Build company data
  console.log("Building company data...");
  const companies: CompanyData[] = [];

  for (const symbol of dedupedSymbols) {
    const quote = quotes.get(symbol);
    const profile = profiles.get(symbol);
    const incomeResult = incomeStatements.get(symbol) as { statements: FMPIncomeStatement[]; reportedCurrency: string } | undefined;
    const annualResult = annualIncome.get(symbol) as { statements: FMPIncomeStatement[]; reportedCurrency: string } | undefined;
    const ratio = ratios.get(symbol) as FMPRatiosTTM | undefined;
    const growthData = growth.get(symbol) as FMPFinancialGrowth | undefined;
    const estimatePair = estimates.get(symbol) as AnalystEstimatePair | undefined;
    const cashFlowResult = cashFlows.get(symbol) as { statements: FMPCashFlowStatement[]; reportedCurrency: string } | undefined;
    const annualCashFlowResult = annualCashFlows.get(symbol) as { statements: FMPCashFlowStatement[]; reportedCurrency: string } | undefined;
    const balanceSheetResult = balanceSheets.get(symbol) as { statement: FMPBalanceSheet; reportedCurrency: string } | undefined;

    if (!quote) continue;

    // Revenue / earnings / margin: validated TTM, else most-recent-annual
    // fallback (see computeIncome). `reportedCurrency` and `localRevenueTTM`
    // feed the forward-EPS FX-basis heuristic below.
    const income = computeIncome(incomeResult, annualResult, fxRates);
    const reportedCurrency = income.currency;
    const ttmRevenue = income.revenueUSD;
    const ttmEarnings = income.earningsUSD;
    const ttmOperatingMargin = income.operatingMargin;
    const localRevenueTTM = income.localRevenue;

    // Derive TTM EPS from FMP's P/E ratio for dynamic calculation later
    let ttmEPS: number | null = null;
    const peRatio = ratio?.priceToEarningsRatioTTM ?? null;
    if (peRatio && peRatio > 0 && quote.price) {
      ttmEPS = quote.price / peRatio;
    }

    // Forward EPS/P/E for the ongoing FY and the next FY. The estimates'
    // currency basis is inferred (FMP is inconsistent — see resolveForwardEps).
    const fwd = computeForwardEstimates(
      estimatePair,
      quote.price,
      reportedCurrency,
      localRevenueTTM,
      fxRates,
      profile?.sector
    );

    // Calculate growth metrics (convert total growth to CAGR)
    let revenueGrowth5Y: number | null = null;
    let revenueGrowth3Y: number | null = null;
    let epsGrowth5Y: number | null = null;
    let epsGrowth3Y: number | null = null;

    if (growthData) {
      if (growthData.fiveYRevenueGrowthPerShare !== null && growthData.fiveYRevenueGrowthPerShare !== undefined) {
        revenueGrowth5Y = totalGrowthToCAGR(growthData.fiveYRevenueGrowthPerShare);
      }
      if (growthData.threeYRevenueGrowthPerShare !== null && growthData.threeYRevenueGrowthPerShare !== undefined) {
        revenueGrowth3Y = totalGrowthToCAGR3Y(growthData.threeYRevenueGrowthPerShare);
      }
      if (growthData.fiveYNetIncomeGrowthPerShare !== null && growthData.fiveYNetIncomeGrowthPerShare !== undefined) {
        epsGrowth5Y = totalGrowthToCAGR(growthData.fiveYNetIncomeGrowthPerShare);
      }
      if (growthData.threeYNetIncomeGrowthPerShare !== null && growthData.threeYNetIncomeGrowthPerShare !== undefined) {
        epsGrowth3Y = totalGrowthToCAGR3Y(growthData.threeYNetIncomeGrowthPerShare);
      }
    }

    // Build 10-year revenue series (newest-first, USD-converted)
    const revenueAnnual = annualResult
      ? buildRevenueAnnual(annualResult.statements, annualResult.reportedCurrency, fxRates)
      : null;

    // Build 10-year diluted-EPS series (newest-first, reported currency)
    const epsAnnual = annualResult ? buildEpsAnnual(annualResult.statements) : null;

    // TTM free cash flow (USD, annual fallback for non-quarterly reporters) and
    // latest net debt (USD)
    const { freeCashFlow: ttmFreeCashFlow, netDebt: latestNetDebt } = computeCashDebt(
      cashFlowResult,
      balanceSheetResult,
      fxRates,
      annualCashFlowResult
    );

    companies.push({
      symbol,
      name: profile?.companyName || quote.name || symbol,
      country: profile?.country || "US",
      sector: profile?.sector || "",
      industry: profile?.industry || "",
      marketCap: quote.marketCap,
      price: quote.price,
      week52High: quote.yearHigh ?? null,
      dailyChangePercent: quote.changePercentage,
      peRatio,
      ttmEPS,
      earnings: ttmEarnings,
      revenue: ttmRevenue,
      operatingMargin: ttmOperatingMargin,
      dividendPercent: ratio?.dividendYieldTTM ?? null,
      forwardPE: fwd.forwardPE,
      forwardEPS: fwd.forwardEPS,
      forwardEPSDate: fwd.forwardEPSDate,
      forwardEPSBasis: fwd.forwardEPSBasis,
      forwardPENext: fwd.forwardPENext,
      forwardEPSNext: fwd.forwardEPSNext,
      forwardEPSNextDate: fwd.forwardEPSNextDate,
      forwardPENext2: fwd.forwardPENext2,
      forwardEPSNext2: fwd.forwardEPSNext2,
      forwardEPSNext2Date: fwd.forwardEPSNext2Date,
      revenueGrowth5Y,
      revenueGrowth3Y,
      epsGrowth5Y,
      epsGrowth3Y,
      revenueAnnual,
      epsAnnual,
      freeCashFlow: ttmFreeCashFlow,
      netDebt: latestNetDebt,
    });
  }

  // Step 7: Sort by market cap and assign ranks
  companies.sort((a, b) => (b.marketCap || 0) - (a.marketCap || 0));
  companies.forEach((c, i) => {
    (c as any).rank = i + 1;
  });

  // Step 8: Convert to DatabaseCompany format
  const timestamp = new Date().toISOString();
  const dbCompanies: DatabaseCompany[] = companies.map((c) => ({
    symbol: c.symbol,
    name: c.name,
    rank: (c as any).rank,
    market_cap: c.marketCap,
    price: c.price,
    week_52_high: c.week52High,
    daily_change_percent: c.dailyChangePercent,
    earnings: c.earnings,
    revenue: c.revenue,
    pe_ratio: c.peRatio,
    ttm_eps: c.ttmEPS,
    forward_pe: c.forwardPE,
    forward_eps: c.forwardEPS,
    forward_eps_date: c.forwardEPSDate,
    forward_eps_basis: c.forwardEPSBasis,
    forward_pe_next: c.forwardPENext,
    forward_eps_next: c.forwardEPSNext,
    forward_eps_next_date: c.forwardEPSNextDate,
    forward_pe_next2: c.forwardPENext2,
    forward_eps_next2: c.forwardEPSNext2,
    forward_eps_next2_date: c.forwardEPSNext2Date,
    dividend_percent: c.dividendPercent,
    operating_margin: c.operatingMargin,
    revenue_growth_5y: c.revenueGrowth5Y,
    revenue_growth_3y: c.revenueGrowth3Y,
    eps_growth_5y: c.epsGrowth5Y,
    eps_growth_3y: c.epsGrowth3Y,
    revenue_annual: c.revenueAnnual,
    eps_annual: c.epsAnnual,
    free_cash_flow: c.freeCashFlow,
    net_debt: c.netDebt,
    country: c.country,
    sector: c.sector,
    industry: c.industry,
    last_updated: timestamp,
  }));

  // Summary stats
  const duration = ((Date.now() - startTime) / 1000 / 60).toFixed(1);
  const stats = {
    total: dbCompanies.length,
    withEarnings: dbCompanies.filter((c) => c.earnings !== null).length,
    withRevenue: dbCompanies.filter((c) => c.revenue !== null).length,
    withPERatio: dbCompanies.filter((c) => c.pe_ratio !== null).length,
    withDividend: dbCompanies.filter((c) => c.dividend_percent !== null).length,
    withMargin: dbCompanies.filter((c) => c.operating_margin !== null).length,
    withForwardPE: dbCompanies.filter((c) => c.forward_pe !== null).length,
    withForwardPENext: dbCompanies.filter((c) => c.forward_pe_next != null).length,
    withForwardPENext2: dbCompanies.filter((c) => c.forward_pe_next2 != null).length,
    usdEstimates: dbCompanies.filter((c) => c.forward_eps_basis === "usd"),
    withRevenueGrowth5Y: dbCompanies.filter((c) => c.revenue_growth_5y !== null).length,
    withRevenueGrowth3Y: dbCompanies.filter((c) => c.revenue_growth_3y !== null).length,
    withEPSGrowth5Y: dbCompanies.filter((c) => c.eps_growth_5y !== null).length,
    withEPSGrowth3Y: dbCompanies.filter((c) => c.eps_growth_3y !== null).length,
    withRevenueAnnual: dbCompanies.filter((c) => c.revenue_annual !== null).length,
    withEpsAnnual: dbCompanies.filter((c) => c.eps_annual !== null).length,
    withFreeCashFlow: dbCompanies.filter((c) => c.free_cash_flow !== null).length,
    withNetDebt: dbCompanies.filter((c) => c.net_debt !== null).length,
  };

  console.log("\n========================================");
  console.log("  Summary");
  console.log("========================================\n");
  console.log(`Total companies:        ${stats.total}`);
  console.log(`With earnings:          ${stats.withEarnings} (${Math.round((stats.withEarnings / stats.total) * 100)}%)`);
  console.log(`With revenue:           ${stats.withRevenue} (${Math.round((stats.withRevenue / stats.total) * 100)}%)`);
  console.log(`With P/E ratio:         ${stats.withPERatio} (${Math.round((stats.withPERatio / stats.total) * 100)}%)`);
  console.log(`With dividend:          ${stats.withDividend} (${Math.round((stats.withDividend / stats.total) * 100)}%)`);
  console.log(`With operating margin:  ${stats.withMargin} (${Math.round((stats.withMargin / stats.total) * 100)}%)`);
  console.log(`With forward PE:        ${stats.withForwardPE} (${Math.round((stats.withForwardPE / stats.total) * 100)}%)`);
  console.log(`With next-FY fwd PE:    ${stats.withForwardPENext} (${Math.round((stats.withForwardPENext / stats.total) * 100)}%)`);
  console.log(`With FY+2 fwd PE:       ${stats.withForwardPENext2} (${Math.round((stats.withForwardPENext2 / stats.total) * 100)}%)`);
  console.log(`USD-denominated estimates (FX conversion skipped): ${stats.usdEstimates.length}`);
  if (stats.usdEstimates.length > 0) {
    console.log(`  ${stats.usdEstimates.map((c) => c.symbol).join(", ")}`);
  }
  console.log(`With revenue growth 5Y: ${stats.withRevenueGrowth5Y} (${Math.round((stats.withRevenueGrowth5Y / stats.total) * 100)}%)`);
  console.log(`With revenue growth 3Y: ${stats.withRevenueGrowth3Y} (${Math.round((stats.withRevenueGrowth3Y / stats.total) * 100)}%)`);
  console.log(`With EPS growth 5Y:     ${stats.withEPSGrowth5Y} (${Math.round((stats.withEPSGrowth5Y / stats.total) * 100)}%)`);
  console.log(`With EPS growth 3Y:     ${stats.withEPSGrowth3Y} (${Math.round((stats.withEPSGrowth3Y / stats.total) * 100)}%)`);
  console.log(`With 10Y revenue trend: ${stats.withRevenueAnnual} (${Math.round((stats.withRevenueAnnual / stats.total) * 100)}%)`);
  console.log(`With 10Y EPS trend:     ${stats.withEpsAnnual} (${Math.round((stats.withEpsAnnual / stats.total) * 100)}%)`);
  console.log(`With FCF:               ${stats.withFreeCashFlow} (${Math.round((stats.withFreeCashFlow / stats.total) * 100)}%)`);
  console.log(`With net debt:          ${stats.withNetDebt} (${Math.round((stats.withNetDebt / stats.total) * 100)}%)`);
  console.log(`\nDuration: ${duration} minutes`);

  // Only alias to symbols that made it into the dataset.
  const keptSymbols = new Set(dbCompanies.map((c) => c.symbol));
  const shareClassAliases = Object.fromEntries(
    Object.entries(dedupAliases).filter(([, a]) => keptSymbols.has(a.symbol))
  );
  console.log(`Share-class aliases: ${Object.keys(shareClassAliases).length}`);

  return {
    companies: dbCompanies,
    lastUpdated: timestamp,
    shareClassAliases,
  };
}

// Export for use in API route
export { runFMPScraper };

// Partial update types
type PartialUpdateType = "forward_pe" | "quotes" | "financials" | "growth" | "pe_ratio" | "week_52_high" | "new_symbols" | "currency_fix" | "annual_revenue" | "annual_eps" | "cash_debt" | "profile";

// Run a partial update (only fetch and update specific fields)
async function runPartialUpdate(updateType: PartialUpdateType): Promise<{
  companies: DatabaseCompany[];
  lastUpdated: string;
}> {
  console.log("\n========================================");
  console.log(`  FMP Partial Update: ${updateType}`);
  console.log("========================================\n");

  globalStartTime = Date.now();
  const startTime = Date.now();

  // Load existing data
  const jsonPath = path.join(process.cwd(), "data", "companies.json");
  if (!fs.existsSync(jsonPath)) {
    throw new Error("No existing companies.json found. Run a full scrape first.");
  }

  const existingData = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
  const existingCompanies: DatabaseCompany[] = existingData.companies;
  const symbols = existingCompanies.map((c) => c.symbol);

  console.log(`Loaded ${symbols.length} symbols from existing data\n`);

  // Create a map for quick lookup
  const companyMap = new Map<string, DatabaseCompany>();
  for (const company of existingCompanies) {
    companyMap.set(company.symbol, { ...company });
  }

  // Fetch only the required data based on update type
  if (updateType === "forward_pe") {
    const fxRates = await fetchFXRates();

    console.log("Fetching quarterly income statements (for currency detection)...");
    const incomeStatements = await processSymbolsBatch(symbols, fetchQuarterlyIncome, "Income statements");
    console.log(`  Got income statements for ${incomeStatements.size} symbols\n`);

    console.log("Fetching analyst estimates...");
    const estimates = await processSymbolsBatch(symbols, fetchAnalystEstimates, "Analyst estimates");
    console.log(`  Got estimates for ${estimates.size} symbols\n`);

    // Update current-, next- and FY+2 forward EPS/P/E for each company. The
    // estimates' currency basis is inferred per symbol (see resolveForwardEps).
    let updated = 0;
    const usdEstimateSymbols: string[] = [];
    for (const [symbol, company] of companyMap) {
      const estimatePair = estimates.get(symbol) as AnalystEstimatePair | undefined;
      const incomeResult = incomeStatements.get(symbol) as { statements: FMPIncomeStatement[]; reportedCurrency: string } | undefined;
      const reportedCurrency = incomeResult?.reportedCurrency || "USD";
      const localRevenueTTM =
        incomeResult && incomeResult.statements.length > 0
          ? incomeResult.statements.reduce((sum, q) => sum + (q.revenue || 0), 0) || null
          : null;
      const fwd = computeForwardEstimates(
        estimatePair,
        company.price,
        reportedCurrency,
        localRevenueTTM,
        fxRates,
        company.sector
      );
      // Only overwrite when we got a usable estimate; otherwise keep stored
      // values (a fetch miss shouldn't wipe data). Next-FY/FY+2 fields follow the
      // same refresh so a vanished FY2 estimate clears the stale figure.
      if (fwd.forwardEPSBasis !== null) {
        company.forward_pe = fwd.forwardPE;
        company.forward_eps = fwd.forwardEPS;
        company.forward_eps_date = fwd.forwardEPSDate;
        company.forward_eps_basis = fwd.forwardEPSBasis;
        company.forward_pe_next = fwd.forwardPENext;
        company.forward_eps_next = fwd.forwardEPSNext;
        company.forward_eps_next_date = fwd.forwardEPSNextDate;
        company.forward_pe_next2 = fwd.forwardPENext2;
        company.forward_eps_next2 = fwd.forwardEPSNext2;
        company.forward_eps_next2_date = fwd.forwardEPSNext2Date;
        if (fwd.forwardEPSBasis === "usd") usdEstimateSymbols.push(symbol);
        updated++;
      }
    }
    console.log(`Updated forward_pe for ${updated} companies`);
    console.log(`USD-denominated estimates (FX conversion skipped): ${usdEstimateSymbols.length}`);
    if (usdEstimateSymbols.length > 0) console.log(`  ${usdEstimateSymbols.join(", ")}`);

  } else if (updateType === "profile") {
    console.log("Fetching profiles (sector, industry, country)...");
    const profiles = await fetchBatchProfiles(symbols);
    console.log(`  Got profiles for ${profiles.size} symbols\n`);

    let updated = 0;
    for (const [symbol, company] of companyMap) {
      const profile = profiles.get(symbol);
      if (profile) {
        company.sector = profile.sector || "";
        company.industry = profile.industry || "";
        // Country is sourced from the same profile endpoint; refresh if present.
        if (profile.country) company.country = profile.country;
        updated++;
      }
    }
    console.log(`Updated profile fields for ${updated} companies`);

  } else if (updateType === "quotes") {
    console.log("Fetching quotes...");
    const quotes = await fetchBatchQuotes(symbols);
    console.log(`  Got quotes for ${quotes.size} symbols\n`);

    // Update quote-related fields
    let updated = 0;
    for (const [symbol, company] of companyMap) {
      const quote = quotes.get(symbol);
      if (quote) {
        company.price = quote.price;
        company.market_cap = quote.marketCap;
        company.week_52_high = quote.yearHigh ?? company.week_52_high ?? null;
        company.daily_change_percent = quote.changePercentage;
        updated++;
      }
    }
    console.log(`Updated quotes for ${updated} companies`);

    // Re-sort by market cap and update ranks
    const sortedCompanies = Array.from(companyMap.values())
      .sort((a, b) => (b.market_cap || 0) - (a.market_cap || 0));
    sortedCompanies.forEach((c, i) => {
      c.rank = i + 1;
    });

  } else if (updateType === "week_52_high") {
    console.log("Fetching quotes...");
    const quotes = await fetchBatchQuotes(symbols);
    console.log(`  Got quotes for ${quotes.size} symbols\n`);

    // Update only week_52_high from quote.yearHigh
    let updated = 0;
    for (const [symbol, company] of companyMap) {
      const quote = quotes.get(symbol);
      if (quote) {
        company.week_52_high = quote.yearHigh ?? company.week_52_high ?? null;
        updated++;
      }
    }
    console.log(`Updated week_52_high for ${updated} companies`);

  } else if (updateType === "financials") {
    const fxRates = await fetchFXRates();

    console.log("Fetching quarterly income statements...");
    const incomeStatements = await processSymbolsBatch(symbols, fetchQuarterlyIncome, "Income statements");
    console.log(`  Got income statements for ${incomeStatements.size} symbols\n`);

    console.log("Fetching annual income statements (10 years)...");
    const annualIncome = await processSymbolsBatch(symbols, fetchAnnualIncome, "Annual income");
    console.log(`  Got annual income for ${annualIncome.size} symbols\n`);

    console.log("Fetching ratios TTM...");
    const ratios = await processSymbolsBatch(symbols, fetchRatiosTTM, "Ratios TTM");
    console.log(`  Got ratios for ${ratios.size} symbols\n`);

    // Update financial fields
    let updated = 0;
    for (const [symbol, company] of companyMap) {
      const incomeResult = incomeStatements.get(symbol) as { statements: FMPIncomeStatement[]; reportedCurrency: string } | undefined;
      const annualResult = annualIncome.get(symbol) as { statements: FMPIncomeStatement[]; reportedCurrency: string } | undefined;
      const ratio = ratios.get(symbol) as FMPRatiosTTM | undefined;

      // Validated TTM, else most-recent-annual fallback (see computeIncome).
      // Guarded writes preserve existing values when a figure is unavailable.
      const income = computeIncome(incomeResult, annualResult, fxRates);
      if (income.source !== null) {
        if (income.revenueUSD !== null) company.revenue = income.revenueUSD;
        if (income.operatingMargin !== null) company.operating_margin = income.operatingMargin;
        if (income.earningsUSD !== null) company.earnings = income.earningsUSD;
        updated++;
      }

      if (annualResult) {
        const series = buildRevenueAnnual(annualResult.statements, annualResult.reportedCurrency, fxRates);
        if (series) {
          company.revenue_annual = series;
        }
        const epsSeries = buildEpsAnnual(annualResult.statements);
        if (epsSeries) {
          company.eps_annual = epsSeries;
        }
      }

      if (ratio) {
        company.pe_ratio = ratio.priceToEarningsRatioTTM ?? company.pe_ratio;
        company.dividend_percent = ratio.dividendYieldTTM ?? company.dividend_percent;
        // Derive TTM EPS from P/E ratio for dynamic calculation later
        if (ratio.priceToEarningsRatioTTM && ratio.priceToEarningsRatioTTM > 0 && company.price) {
          company.ttm_eps = company.price / ratio.priceToEarningsRatioTTM;
        }
      }
    }
    console.log(`Updated financials for ${updated} companies`);

  } else if (updateType === "growth") {
    console.log("Fetching financial growth...");
    const growth = await processSymbolsBatch(symbols, fetchFinancialGrowth, "Financial growth");
    console.log(`  Got growth data for ${growth.size} symbols\n`);

    // Update growth fields
    let updated = 0;
    for (const [symbol, company] of companyMap) {
      const growthData = growth.get(symbol) as FMPFinancialGrowth | undefined;

      if (growthData) {
        if (growthData.fiveYRevenueGrowthPerShare !== null && growthData.fiveYRevenueGrowthPerShare !== undefined) {
          company.revenue_growth_5y = totalGrowthToCAGR(growthData.fiveYRevenueGrowthPerShare);
        }
        if (growthData.threeYRevenueGrowthPerShare !== null && growthData.threeYRevenueGrowthPerShare !== undefined) {
          company.revenue_growth_3y = totalGrowthToCAGR3Y(growthData.threeYRevenueGrowthPerShare);
        }
        if (growthData.fiveYNetIncomeGrowthPerShare !== null && growthData.fiveYNetIncomeGrowthPerShare !== undefined) {
          company.eps_growth_5y = totalGrowthToCAGR(growthData.fiveYNetIncomeGrowthPerShare);
        }
        if (growthData.threeYNetIncomeGrowthPerShare !== null && growthData.threeYNetIncomeGrowthPerShare !== undefined) {
          company.eps_growth_3y = totalGrowthToCAGR3Y(growthData.threeYNetIncomeGrowthPerShare);
        }
        updated++;
      }
    }
    console.log(`Updated growth data for ${updated} companies`);

  } else if (updateType === "pe_ratio") {
    console.log("Fetching ratios TTM...");
    const ratios = await processSymbolsBatch(symbols, fetchRatiosTTM, "Ratios TTM");
    console.log(`  Got ratios for ${ratios.size} symbols\n`);

    // Update only pe_ratio and ttm_eps
    let updated = 0;
    for (const [symbol, company] of companyMap) {
      const ratio = ratios.get(symbol) as FMPRatiosTTM | undefined;
      if (ratio?.priceToEarningsRatioTTM && ratio.priceToEarningsRatioTTM > 0) {
        company.pe_ratio = ratio.priceToEarningsRatioTTM;
        if (company.price) {
          company.ttm_eps = company.price / ratio.priceToEarningsRatioTTM;
        }
        updated++;
      }
    }
    console.log(`Updated pe_ratio for ${updated} companies`);

  } else if (updateType === "currency_fix") {
    // Fix currency mismatch: convert revenue/earnings/forward_eps from reporting currency to USD
    // Only updates companies where reportedCurrency != 'USD'
    const fxRates = await fetchFXRates();

    console.log("Fetching quarterly income statements (for currency detection)...");
    const incomeStatements = await processSymbolsBatch(symbols, fetchQuarterlyIncome, "Income statements");
    console.log(`  Got income statements for ${incomeStatements.size} symbols\n`);

    console.log("Fetching analyst estimates...");
    const estimates = await processSymbolsBatch(symbols, fetchAnalystEstimates, "Analyst estimates");
    console.log(`  Got estimates for ${estimates.size} symbols\n`);

    let updated = 0;
    let skippedUSD = 0;
    const usdEstimateSymbols: string[] = [];
    for (const [symbol, company] of companyMap) {
      const incomeResult = incomeStatements.get(symbol) as { statements: FMPIncomeStatement[]; reportedCurrency: string } | undefined;
      if (!incomeResult) continue;

      const reportedCurrency = incomeResult.reportedCurrency;
      if (reportedCurrency === "USD") {
        skippedUSD++;
        continue;
      }

      const stmts = incomeResult.statements;

      // Recompute and convert revenue/earnings from income statements. Only when
      // the quarters form a valid TTM (see hasValidTtmQuarters); otherwise leave
      // the stored values untouched — this manual FX-fix path fetches no annual
      // series to fall back to, and the daily full scrape handles such rows.
      let localRevenueTTM: number | null = null;
      if (hasValidTtmQuarters(stmts)) {
        const revenue = stmts.reduce((sum, q) => sum + (q.revenue || 0), 0);
        const netIncome = stmts.reduce((sum, q) => sum + (q.netIncome || 0), 0);
        const operatingIncome = stmts.reduce((sum, q) => sum + (q.operatingIncome || 0), 0);

        if (revenue > 0) {
          localRevenueTTM = revenue;
          company.revenue = toUSD(revenue, reportedCurrency, fxRates);
          company.operating_margin = operatingIncome / revenue;
        }
        if (netIncome !== 0) {
          company.earnings = toUSD(netIncome, reportedCurrency, fxRates);
        }
      }

      // Resolve forward EPS (inferred currency basis) and recalculate the
      // current-, next- and FY+2 forward P/Es
      const estimatePair = estimates.get(symbol) as AnalystEstimatePair | undefined;
      const fwd = computeForwardEstimates(
        estimatePair,
        company.price,
        reportedCurrency,
        localRevenueTTM,
        fxRates,
        company.sector
      );
      if (fwd.forwardEPSBasis !== null) {
        company.forward_pe = fwd.forwardPE;
        company.forward_eps = fwd.forwardEPS;
        company.forward_eps_date = fwd.forwardEPSDate;
        company.forward_eps_basis = fwd.forwardEPSBasis;
        company.forward_pe_next = fwd.forwardPENext;
        company.forward_eps_next = fwd.forwardEPSNext;
        company.forward_eps_next_date = fwd.forwardEPSNextDate;
        company.forward_pe_next2 = fwd.forwardPENext2;
        company.forward_eps_next2 = fwd.forwardEPSNext2;
        company.forward_eps_next2_date = fwd.forwardEPSNext2Date;
        if (fwd.forwardEPSBasis === "usd") usdEstimateSymbols.push(symbol);
      }

      updated++;
    }
    console.log(`Fixed currency for ${updated} non-USD companies (skipped ${skippedUSD} USD companies)`);
    console.log(`USD-denominated estimates (FX conversion skipped): ${usdEstimateSymbols.length}`);
    if (usdEstimateSymbols.length > 0) console.log(`  ${usdEstimateSymbols.join(", ")}`);

  } else if (updateType === "annual_revenue") {
    // Backfill/refresh the 10Y annual revenue series (and opportunistically EPS)
    // for all existing companies — same fetch populates both.
    const fxRates = await fetchFXRates();

    console.log("Fetching annual income statements (10 years)...");
    const annualIncome = await processSymbolsBatch(symbols, fetchAnnualIncome, "Annual income");
    console.log(`  Got annual income for ${annualIncome.size} symbols\n`);

    let updated = 0;
    let epsUpdated = 0;
    for (const [symbol, company] of companyMap) {
      const result = annualIncome.get(symbol) as { statements: FMPIncomeStatement[]; reportedCurrency: string } | undefined;
      if (!result) continue;
      const series = buildRevenueAnnual(result.statements, result.reportedCurrency, fxRates);
      if (series) {
        company.revenue_annual = series;
        updated++;
      }
      const epsSeries = buildEpsAnnual(result.statements);
      if (epsSeries) {
        company.eps_annual = epsSeries;
        epsUpdated++;
      }
    }
    console.log(`Updated annual revenue series for ${updated} companies (also EPS for ${epsUpdated})`);

  } else if (updateType === "annual_eps") {
    // Backfill/refresh the 10Y annual diluted-EPS series (and opportunistically
    // revenue) for all existing companies — same fetch populates both.
    const fxRates = await fetchFXRates();

    console.log("Fetching annual income statements (10 years)...");
    const annualIncome = await processSymbolsBatch(symbols, fetchAnnualIncome, "Annual income");
    console.log(`  Got annual income for ${annualIncome.size} symbols\n`);

    let updated = 0;
    let revUpdated = 0;
    for (const [symbol, company] of companyMap) {
      const result = annualIncome.get(symbol) as { statements: FMPIncomeStatement[]; reportedCurrency: string } | undefined;
      if (!result) continue;
      const series = buildEpsAnnual(result.statements);
      if (series) {
        company.eps_annual = series;
        updated++;
      }
      const revSeries = buildRevenueAnnual(result.statements, result.reportedCurrency, fxRates);
      if (revSeries) {
        company.revenue_annual = revSeries;
        revUpdated++;
      }
    }
    console.log(`Updated annual EPS series for ${updated} companies (also revenue for ${revUpdated})`);

  } else if (updateType === "cash_debt") {
    // Refresh only free_cash_flow (TTM) and net_debt (latest quarter) for all
    // existing companies. Cheap enough to run independent of the full scrape.
    const fxRates = await fetchFXRates();

    console.log("Fetching quarterly cash-flow statements...");
    const cashFlows = await processSymbolsBatch(symbols, fetchQuarterlyCashFlow, "Cash flow");
    console.log(`  Got cash flow for ${cashFlows.size} symbols\n`);

    // Annual cash-flow fallback — only for symbols whose quarterly series isn't a
    // clean TTM (semi-annual reporters, short-history listings); see computeCashDebt.
    const symbolsNeedingAnnualCf = symbols.filter((symbol) => {
      const cf = cashFlows.get(symbol) as { statements: FMPCashFlowStatement[] } | undefined;
      return !cf || !hasValidTtmQuarters(cf.statements);
    });
    console.log(`Fetching annual cash-flow statements (FCF fallback for ${symbolsNeedingAnnualCf.length} non-quarterly reporters)...`);
    const annualCashFlows = await processSymbolsBatch(symbolsNeedingAnnualCf, fetchAnnualCashFlow, "Annual cash flow");
    console.log(`  Got annual cash flow for ${annualCashFlows.size} symbols\n`);

    console.log("Fetching latest balance sheets...");
    const balanceSheets = await processSymbolsBatch(symbols, fetchLatestBalanceSheet, "Balance sheet");
    console.log(`  Got balance sheets for ${balanceSheets.size} symbols\n`);

    let fcfUpdated = 0;
    let debtUpdated = 0;
    for (const [symbol, company] of companyMap) {
      const cf = cashFlows.get(symbol) as { statements: FMPCashFlowStatement[]; reportedCurrency: string } | undefined;
      const annualCf = annualCashFlows.get(symbol) as { statements: FMPCashFlowStatement[]; reportedCurrency: string } | undefined;
      const bs = balanceSheets.get(symbol) as { statement: FMPBalanceSheet; reportedCurrency: string } | undefined;
      const { freeCashFlow, netDebt } = computeCashDebt(cf, bs, fxRates, annualCf);
      if (freeCashFlow !== null) {
        company.free_cash_flow = freeCashFlow;
        fcfUpdated++;
      }
      if (netDebt !== null) {
        company.net_debt = netDebt;
        debtUpdated++;
      }
    }
    console.log(`Updated FCF for ${fcfUpdated} companies, net debt for ${debtUpdated} companies`);

  } else if (updateType === "new_symbols") {
    // Find supplemental symbols not already in the dataset
    const existingSymbolSet = new Set(symbols);
    const newSymbols = SUPPLEMENTAL_SYMBOLS.filter(s => !existingSymbolSet.has(s));

    if (newSymbols.length === 0) {
      console.log("All supplemental symbols already present in dataset. Nothing to do.");
      return { companies: existingCompanies, lastUpdated: existingData.lastUpdated };
    }

    console.log(`Found ${newSymbols.length} new symbols to fetch: ${newSymbols.slice(0, 10).join(", ")}${newSymbols.length > 10 ? "..." : ""}\n`);

    const fxRates = await fetchFXRates();

    // Fetch all data for new symbols
    console.log("Fetching quotes...");
    const quotes = await fetchBatchQuotes(newSymbols);
    console.log(`  Got quotes for ${quotes.size} symbols\n`);

    // Filter to symbols with valid quotes and market cap >= $100M
    const validNewSymbols = newSymbols.filter(s => {
      const quote = quotes.get(s);
      return quote && quote.marketCap && quote.marketCap >= 100_000_000;
    });
    console.log(`Valid new symbols after quote filter: ${validNewSymbols.length}\n`);

    console.log("Fetching profiles...");
    const profiles = await fetchBatchProfiles(validNewSymbols);
    console.log(`  Got profiles for ${profiles.size} symbols\n`);

    console.log("Fetching quarterly income statements...");
    const incomeStatements = await processSymbolsBatch(validNewSymbols, fetchQuarterlyIncome, "Income statements");
    console.log(`  Got income statements for ${incomeStatements.size} symbols\n`);

    console.log("Fetching annual income statements (10 years)...");
    const annualIncome = await processSymbolsBatch(validNewSymbols, fetchAnnualIncome, "Annual income");
    console.log(`  Got annual income for ${annualIncome.size} symbols\n`);

    console.log("Fetching ratios TTM...");
    const ratios = await processSymbolsBatch(validNewSymbols, fetchRatiosTTM, "Ratios TTM");
    console.log(`  Got ratios for ${ratios.size} symbols\n`);

    console.log("Fetching financial growth...");
    const growthData = await processSymbolsBatch(validNewSymbols, fetchFinancialGrowth, "Financial growth");
    console.log(`  Got growth data for ${growthData.size} symbols\n`);

    console.log("Fetching analyst estimates...");
    const estData = await processSymbolsBatch(validNewSymbols, fetchAnalystEstimates, "Analyst estimates");
    console.log(`  Got estimates for ${estData.size} symbols\n`);

    // Build CompanyData objects for new symbols
    console.log("Building company data for new symbols...");
    const timestamp = new Date().toISOString();
    let addedCount = 0;

    for (const symbol of validNewSymbols) {
      const quote = quotes.get(symbol);
      const profile = profiles.get(symbol);
      const incomeResult = incomeStatements.get(symbol) as { statements: FMPIncomeStatement[]; reportedCurrency: string } | undefined;
      const annualResult = annualIncome.get(symbol) as { statements: FMPIncomeStatement[]; reportedCurrency: string } | undefined;
      const ratio = ratios.get(symbol) as FMPRatiosTTM | undefined;
      const gd = growthData.get(symbol) as FMPFinancialGrowth | undefined;
      const estimatePair = estData.get(symbol) as AnalystEstimatePair | undefined;

      if (!quote) continue;

      const reportedCurrency = incomeResult?.reportedCurrency || "USD";
      const revenueAnnual = annualResult
        ? buildRevenueAnnual(annualResult.statements, annualResult.reportedCurrency, fxRates)
        : null;
      const epsAnnual = annualResult ? buildEpsAnnual(annualResult.statements) : null;

      // Validated TTM, else most-recent-annual fallback (see computeIncome).
      const income = computeIncome(incomeResult, annualResult, fxRates);
      const ttmRevenue = income.revenueUSD;
      const ttmEarnings = income.earningsUSD;
      const ttmOperatingMargin = income.operatingMargin;

      // Derive TTM EPS from FMP's P/E ratio
      let ttmEPS: number | null = null;
      const peRatio = ratio?.priceToEarningsRatioTTM ?? null;
      if (peRatio && peRatio > 0 && quote.price) {
        ttmEPS = quote.price / peRatio;
      }

      // Forward EPS/P/E for the ongoing FY and the next FY (inferred currency
      // basis — see resolveForwardEps)
      const fwd = computeForwardEstimates(
        estimatePair,
        quote.price,
        reportedCurrency,
        income.localRevenue,
        fxRates,
        profile?.sector
      );

      // Growth metrics (convert total growth to CAGR)
      let revenueGrowth5Y: number | null = null;
      let revenueGrowth3Y: number | null = null;
      let epsGrowth5Y: number | null = null;
      let epsGrowth3Y: number | null = null;

      if (gd) {
        if (gd.fiveYRevenueGrowthPerShare !== null && gd.fiveYRevenueGrowthPerShare !== undefined) {
          revenueGrowth5Y = totalGrowthToCAGR(gd.fiveYRevenueGrowthPerShare);
        }
        if (gd.threeYRevenueGrowthPerShare !== null && gd.threeYRevenueGrowthPerShare !== undefined) {
          revenueGrowth3Y = totalGrowthToCAGR3Y(gd.threeYRevenueGrowthPerShare);
        }
        if (gd.fiveYNetIncomeGrowthPerShare !== null && gd.fiveYNetIncomeGrowthPerShare !== undefined) {
          epsGrowth5Y = totalGrowthToCAGR(gd.fiveYNetIncomeGrowthPerShare);
        }
        if (gd.threeYNetIncomeGrowthPerShare !== null && gd.threeYNetIncomeGrowthPerShare !== undefined) {
          epsGrowth3Y = totalGrowthToCAGR3Y(gd.threeYNetIncomeGrowthPerShare);
        }
      }

      const dbCompany: DatabaseCompany = {
        symbol,
        name: profile?.companyName || quote.name || symbol,
        rank: null,
        market_cap: quote.marketCap,
        price: quote.price,
        week_52_high: quote.yearHigh ?? null,
        daily_change_percent: quote.changePercentage,
        earnings: ttmEarnings,
        revenue: ttmRevenue,
        pe_ratio: peRatio,
        ttm_eps: ttmEPS,
        forward_pe: fwd.forwardPE,
        forward_eps: fwd.forwardEPS,
        forward_eps_date: fwd.forwardEPSDate,
        forward_eps_basis: fwd.forwardEPSBasis,
        forward_pe_next: fwd.forwardPENext,
        forward_eps_next: fwd.forwardEPSNext,
        forward_eps_next_date: fwd.forwardEPSNextDate,
        forward_pe_next2: fwd.forwardPENext2,
        forward_eps_next2: fwd.forwardEPSNext2,
        forward_eps_next2_date: fwd.forwardEPSNext2Date,
        dividend_percent: ratio?.dividendYieldTTM ?? null,
        operating_margin: ttmOperatingMargin,
        revenue_growth_5y: revenueGrowth5Y,
        revenue_growth_3y: revenueGrowth3Y,
        eps_growth_5y: epsGrowth5Y,
        eps_growth_3y: epsGrowth3Y,
        revenue_annual: revenueAnnual,
        eps_annual: epsAnnual,
        free_cash_flow: null,
        net_debt: null,
        country: profile?.country || "US",
        sector: profile?.sector || "",
        industry: profile?.industry || "",
        last_updated: timestamp,
      };

      companyMap.set(symbol, dbCompany);
      addedCount++;
    }

    console.log(`Added ${addedCount} new companies`);

    // Re-sort by market cap and reassign all ranks
    const allCompanies = Array.from(companyMap.values())
      .sort((a, b) => (b.market_cap || 0) - (a.market_cap || 0));
    allCompanies.forEach((c, i) => {
      c.rank = i + 1;
    });

    // Replace companyMap contents with sorted data
    companyMap.clear();
    for (const c of allCompanies) {
      companyMap.set(c.symbol, c);
    }
  }

  // Update timestamp for all companies
  const timestamp = new Date().toISOString();
  for (const company of companyMap.values()) {
    company.last_updated = timestamp;
  }

  const dbCompanies = Array.from(companyMap.values());

  // Summary
  const duration = ((Date.now() - startTime) / 1000 / 60).toFixed(1);
  console.log(`\nDuration: ${duration} minutes`);

  return {
    companies: dbCompanies,
    lastUpdated: timestamp,
  };
}

// Parse CLI arguments
function parseArgs(): { only?: PartialUpdateType } {
  const args = process.argv.slice(2);
  const onlyIndex = args.indexOf("--only");

  if (onlyIndex !== -1 && args[onlyIndex + 1]) {
    const updateType = args[onlyIndex + 1] as PartialUpdateType;
    const validTypes: PartialUpdateType[] = ["forward_pe", "quotes", "financials", "growth", "pe_ratio", "week_52_high", "new_symbols", "currency_fix", "annual_revenue", "annual_eps", "cash_debt", "profile"];
    if (!validTypes.includes(updateType)) {
      console.error(`Error: Invalid update type '${updateType}'`);
      console.error(`Valid types: ${validTypes.join(", ")}`);
      process.exit(1);
    }
    return { only: updateType };
  }

  return {};
}

function readExistingShareClassAliases(): Record<string, ShareClassAlias> {
  const jsonPath = path.join(process.cwd(), "data", "companies.json");
  try {
    return JSON.parse(fs.readFileSync(jsonPath, "utf-8")).shareClassAliases ?? {};
  } catch {
    return {};
  }
}

// Main function for CLI
async function main() {
  if (!FMP_API_KEY) {
    console.error("Error: FMP_API_KEY not found in environment");
    console.error("Please set it in .env.local or environment variables");
    process.exit(1);
  }

  const args = parseArgs();

  // Run either partial update or full scrape
  // Partial updates don't re-run the dedup, so they carry the existing aliases forward.
  const { companies, lastUpdated, shareClassAliases } = args.only
    ? { ...(await runPartialUpdate(args.only)), shareClassAliases: readExistingShareClassAliases() }
    : await runFMPScraper();

  // Tag every row with detected data-quality issues. Recomputed on every write
  // (including partial updates) so flags reflect the current stored values.
  const issueCounts = new Map<string, number>(DATA_QUALITY_ISSUE_CODES.map((c) => [c, 0]));
  let flaggedRows = 0;
  for (const company of companies) {
    const issues = detectDataQualityIssues(company);
    company.data_quality_issues = issues;
    if (issues.length > 0) flaggedRows++;
    for (const code of issues) issueCounts.set(code, (issueCounts.get(code) ?? 0) + 1);
  }
  console.log(`\nData quality: ${flaggedRows} of ${companies.length} rows flagged`);
  for (const [code, count] of issueCounts) {
    if (count > 0) console.log(`  ${code}: ${count}`);
  }

  // Write to local JSON file
  const jsonPath = path.join(process.cwd(), "data", "companies.json");
  const jsonData = {
    companies,
    lastUpdated,
    exportedAt: lastUpdated,
    shareClassAliases,
  };

  // Ensure data directory exists
  const dataDir = path.dirname(jsonPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  fs.writeFileSync(jsonPath, JSON.stringify(jsonData, null, 2));
  console.log(`\nWrote ${companies.length} companies to data/companies.json`);

  // Upload to Vercel Blob if token is available
  if (BLOB_TOKEN) {
    console.log("\nUploading to Vercel Blob...");
    try {
      const blob = await put("companies.json", JSON.stringify(jsonData), {
        access: "public",
        addRandomSuffix: false,
        allowOverwrite: true,
        token: BLOB_TOKEN,
      });
      console.log(`Uploaded to: ${blob.url}`);
    } catch (error: any) {
      console.error("Failed to upload to Vercel Blob:", error.message);
    }
  }

  console.log("\nFMP scraper complete!");
}

// Run if called directly (not imported)
const isMainModule = typeof require !== 'undefined' && require.main === module;
const isDirectRun = process.argv[1]?.includes('fmp-scraper');

if (isMainModule || isDirectRun) {
  main().catch((error) => {
    // Don't dump the whole AxiosError: it's ~170 lines and includes the API key in the URL.
    if (axios.isAxiosError(error)) {
      const url = (error.config?.url || "").replace(/apikey=[^&]+/, "apikey=***");
      console.error(`Fatal error: ${error.message} (${error.code || error.response?.status}) ${url}`);
    } else {
      console.error("Fatal error:", error);
    }
    process.exit(1);
  });
}
