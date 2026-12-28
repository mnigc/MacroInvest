/**
 * 大师持仓（SEC 13F）读侧：查询 Supabase + 调仓动作派生。
 * 每期的集中度 / 换手 / 环比由同步脚本算好写回 guru_filings（量化大厂单季持仓上万行，
 * 读侧不再跨全史重算）；这里只做最新两期的逐股对比。
 */
import { db } from "./db";

const queryCache = new Map<string, { at: number; value: unknown }>();
async function cached<T>(key: string, fn: () => Promise<T>, ttlMs = 60_000): Promise<T> {
  const hit = queryCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
  const value = await fn();
  queryCache.set(key, { at: Date.now(), value });
  return value;
}

export interface GuruMeta {
  slug: string;
  ciks: string[];
  name: string;
  nameZh: string | null;
  principal: string;
  principalZh: string | null;
  style: string;
  sortOrder: number;
}

export interface GuruFiling {
  slug: string;
  period: string;
  filingDate: string;
  formType: string;
  accession: string;
  cik: string;
  amendmentType: string | null;
  managerName: string | null;
  holdingsCount: number;
  totalValueUsd: number;
  valueUnitFactor: number;
  top10Pct: number | null;
  turnoverPct: number | null;
  qoqValuePct: number | null;
  sourceUrl: string;
}

export interface HoldingRow {
  slug: string;
  period: string;
  cusip: string;
  putCall: string;
  issuerName: string;
  titleOfClass: string;
  valueUsd: number;
  shares: number;
  ticker: string | null;
}

/* ---------- 纯函数：调仓动作 ---------- */

export type Action = "new" | "add" | "trim" | "exit" | "hold";

export interface PositionDelta {
  cusip: string;
  putCall: string;
  issuerName: string;
  titleOfClass: string;
  ticker: string | null;
  shares: number;
  prevShares: number | null;
  valueUsd: number;
  prevValueUsd: number | null;
  weight: number;
  deltaShares: number;
  /** 相对上季股数变动；新进/清仓为 null（不适用） */
  deltaPct: number | null;
  action: Action;
}

const keyOf = (h: { cusip: string; putCall: string }): string => `${h.cusip}|${h.putCall}`;

/** 本季 vs 上季持仓明细：并集（本季 + 已清仓），带动作分类 */
export function buildPositionDeltas(cur: HoldingRow[], prev: HoldingRow[]): PositionDelta[] {
  const total = cur.reduce((s, r) => s + r.valueUsd, 0);
  const prevMap = new Map(prev.map((r) => [keyOf(r), r]));
  const curKeys = new Set<string>();
  const out: PositionDelta[] = [];

  for (const c of cur) {
    const k = keyOf(c);
    curKeys.add(k);
    const p = prevMap.get(k);
    const deltaShares = c.shares - (p?.shares ?? 0);
    const deltaPct = p && p.shares > 0 ? deltaShares / p.shares : null;
    let action: Action;
    if (!p) action = "new";
    else if (deltaPct !== null && Math.abs(deltaPct) < 0.005) action = "hold";
    else action = deltaShares > 0 ? "add" : "trim";
    out.push({
      cusip: c.cusip,
      putCall: c.putCall,
      issuerName: c.issuerName,
      titleOfClass: c.titleOfClass,
      ticker: c.ticker,
      shares: c.shares,
      prevShares: p?.shares ?? null,
      valueUsd: c.valueUsd,
      prevValueUsd: p?.valueUsd ?? null,
      weight: total > 0 ? c.valueUsd / total : 0,
      deltaShares,
      deltaPct,
      action,
    });
  }
  for (const p of prev) {
    const k = keyOf(p);
    if (curKeys.has(k)) continue;
    out.push({
      cusip: p.cusip,
      putCall: p.putCall,
      issuerName: p.issuerName,
      titleOfClass: p.titleOfClass,
      ticker: p.ticker,
      shares: 0,
      prevShares: p.shares,
      valueUsd: 0,
      prevValueUsd: p.valueUsd,
      weight: 0,
      deltaShares: -p.shares,
      deltaPct: null,
      action: "exit",
    });
  }
  // 本季市值降序；已清仓按上季市值排在后面
  return out.sort((a, b) => b.valueUsd - a.valueUsd || (b.prevValueUsd ?? 0) - (a.prevValueUsd ?? 0));
}

export function countActions(rows: PositionDelta[]): Record<Action, number> {
  const out: Record<Action, number> = { new: 0, add: 0, trim: 0, exit: 0, hold: 0 };
  for (const r of rows) out[r.action]++;
  return out;
}

/* ---------- 查询 ---------- */

async function fetchGurus(): Promise<GuruMeta[]> {
  return cached("gurus:meta", async () => {
    const { rows } = await db.query<GuruMeta>(
      `select slug, ciks, name, name_zh as "nameZh", principal, principal_zh as "principalZh", style, sort_order as "sortOrder"
       from gurus order by sort_order, slug`,
    );
    return rows;
  });
}

const FILING_COLS = `slug, to_char(period_of_report, 'YYYY-MM-DD') as period,
       to_char(filing_date, 'YYYY-MM-DD') as "filingDate", form_type as "formType",
       accession, cik, amendment_type as "amendmentType", manager_name as "managerName",
       holdings_count as "holdingsCount", total_value_usd as "totalValueUsd",
       value_unit_factor as "valueUnitFactor", top10_pct as "top10Pct",
       turnover_pct as "turnoverPct", qoq_value_pct as "qoqValuePct", source_url as "sourceUrl"`;

async function fetchFilings(slugs: string[] | null): Promise<GuruFiling[]> {
  return cached(`gurus:filings:${slugs ? slugs.join(",") : "all"}`, async () => {
    const { rows } = await db.query<GuruFiling>(
      `select ${FILING_COLS} from guru_filings
       where ($1::text[] is null or slug = any($1))
       order by slug, period_of_report desc`,
      [slugs],
    );
    return rows;
  });
}

async function fetchHoldings(slugs: string[] | null, periodsPerSlug: number): Promise<HoldingRow[]> {
  return cached(`gurus:holdings:${slugs ? slugs.join(",") : "all"}:${periodsPerSlug}`, async () => {
    const { rows } = await db.query<HoldingRow>(
      `with ranked as (
         select slug, period_of_report,
                row_number() over (partition by slug order by period_of_report desc) as rn
         from guru_filings
         where ($1::text[] is null or slug = any($1))
       )
       select h.slug, to_char(h.period_of_report, 'YYYY-MM-DD') as period, h.cusip,
              h.put_call as "putCall", h.issuer_name as "issuerName", h.title_of_class as "titleOfClass",
              h.value_usd as "valueUsd", h.shares, m.ticker
       from ranked r
       join guru_holdings h on h.slug = r.slug and h.period_of_report = r.period_of_report
       left join cusip_map m on m.cusip = h.cusip
       where r.rn <= $2
       order by h.slug, h.period_of_report desc, h.value_usd desc`,
      [slugs, periodsPerSlug],
    );
    return rows;
  });
}

export function quarterOf(period: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(period);
  if (!m) return period;
  return `${m[1]}Q${Math.floor((Number(m[2]) - 1) / 3) + 1}`;
}

export interface GuruBoardRow {
  slug: string;
  name: string;
  nameZh: string | null;
  principal: string;
  principalZh: string | null;
  style: string;
  cik: string;
  period: string;
  quarter: string;
  isLatest: boolean;
  filingDate: string;
  formType: string;
  amendmentType: string | null;
  sourceUrl: string;
  totalValueUsd: number;
  holdingsCount: number;
  top10Pct: number;
  turnoverPct: number | null;
  qoqValuePct: number | null;
  topHolding: { issuerName: string; ticker: string | null; weight: number } | null;
  prevPeriod: string | null;
  periodCount: number;
}

export interface GuruBoard {
  rows: GuruBoardRow[];
  latestPeriod: string | null;
  latestQuarter: string;
  latestFilingDate: string;
  totalValueLatest: number;
  latestCount: number;
  medianTop10: number | null;
}

async function fetchTopHoldings(): Promise<Map<string, { issuerName: string; ticker: string | null; valueUsd: number }>> {
  return cached("gurus:topHoldings", async () => {
    const { rows } = await db.query<{ slug: string; issuerName: string; ticker: string | null; valueUsd: number }>(
      `with latest as (select slug, max(period_of_report) as period from guru_filings group by slug)
       select distinct on (h.slug) h.slug, h.issuer_name as "issuerName", m.ticker, h.value_usd as "valueUsd"
       from latest l
       join guru_holdings h on h.slug = l.slug and h.period_of_report = l.period
       left join cusip_map m on m.cusip = h.cusip
       order by h.slug, h.value_usd desc`,
    );
    return new Map(rows.map((r) => [r.slug, { issuerName: r.issuerName, ticker: r.ticker, valueUsd: r.valueUsd }]));
  });
}

/** 列表页：每位大师的最新季度摘要（指标取同步落库值，第一大重仓单独查一行） */
export async function getGuruBoard(): Promise<GuruBoard> {
  return cached("gurus:board", async () => {
    const gurus = await fetchGurus();
    if (!gurus.length) {
      return { rows: [], latestPeriod: null, latestQuarter: "—", latestFilingDate: "—", totalValueLatest: 0, latestCount: 0, medianTop10: null };
    }
    const [filings, tops] = await Promise.all([fetchFilings(null), fetchTopHoldings()]);
    const filingsBySlug = new Map<string, GuruFiling[]>();
    for (const f of filings) {
      const list = filingsBySlug.get(f.slug);
      if (list) list.push(f);
      else filingsBySlug.set(f.slug, [f]);
    }
    const latestPeriod = filings.reduce((mx, f) => (f.period > mx ? f.period : mx), "");
    const rows: GuruBoardRow[] = [];
    for (const g of gurus) {
      const list = filingsBySlug.get(g.slug) ?? [];
      const latest = list[0];
      if (!latest) continue;
      const prev = list[1] ?? null;
      const top = tops.get(g.slug);
      rows.push({
        slug: g.slug,
        name: g.name,
        nameZh: g.nameZh,
        principal: g.principal,
        principalZh: g.principalZh,
        style: g.style,
        cik: latest.cik,
        period: latest.period,
        quarter: quarterOf(latest.period),
        isLatest: latest.period === latestPeriod,
        filingDate: latest.filingDate,
        formType: latest.formType,
        amendmentType: latest.amendmentType,
        sourceUrl: latest.sourceUrl,
        totalValueUsd: latest.totalValueUsd,
        holdingsCount: latest.holdingsCount,
        top10Pct: latest.top10Pct ?? 0,
        turnoverPct: latest.turnoverPct,
        qoqValuePct: latest.qoqValuePct,
        topHolding: top && latest.totalValueUsd > 0 ? { issuerName: top.issuerName, ticker: top.ticker, weight: top.valueUsd / latest.totalValueUsd } : null,
        prevPeriod: prev?.period ?? null,
        periodCount: list.length,
      });
    }
    rows.sort((a, b) => b.totalValueUsd - a.totalValueUsd);
    const latestRows = rows.filter((r) => r.isLatest);
    const latestFilingDate = latestRows.reduce((mx, r) => (r.filingDate > mx ? r.filingDate : mx), "");
    const tops10 = latestRows.map((r) => r.top10Pct).sort((a, b) => a - b);
    const medianTop10 = tops10.length ? (tops10.length % 2 ? tops10[(tops10.length - 1) / 2]! : (tops10[tops10.length / 2 - 1]! + tops10[tops10.length / 2]!) / 2) : null;
    return {
      rows,
      latestPeriod: latestPeriod || null,
      latestQuarter: latestPeriod ? quarterOf(latestPeriod) : "—",
      latestFilingDate: latestFilingDate || "—",
      totalValueLatest: latestRows.reduce((s, r) => s + r.totalValueUsd, 0),
      latestCount: latestRows.length,
      medianTop10,
    };
  });
}

export async function getGuruSlugs(): Promise<string[]> {
  const board = await getGuruBoard();
  return board.rows.map((r) => r.slug);
}

export interface GuruHistoryRow {
  period: string;
  quarter: string;
  filingDate: string;
  formType: string;
  amendmentType: string | null;
  holdingsCount: number;
  totalValueUsd: number;
  top10Pct: number;
  turnoverPct: number | null;
  qoqValuePct: number | null;
}

export interface GuruDetail extends GuruBoardRow {
  history: GuruHistoryRow[];
  positions: PositionDelta[];
  actionCounts: Record<Action, number>;
  /** 该管理人已入库的季度数 */
  totalPeriods: number;
  ciks: string[];
}

const HISTORY_PERIODS = 12;

/** 详情页：最新两期逐股对比 + 近 12 季轨迹（轨迹取库里已算好的每期指标） */
export async function getGuruDetail(slug: string): Promise<GuruDetail | null> {
  const board = await getGuruBoard();
  const row = board.rows.find((r) => r.slug === slug);
  if (!row) return null;
  const [gurus, filings, holdings] = await Promise.all([fetchGurus(), fetchFilings([slug]), fetchHoldings([slug], 2)]);
  const meta = gurus.find((g) => g.slug === slug);
  const history: GuruHistoryRow[] = filings.slice(0, HISTORY_PERIODS).map((f) => ({
    period: f.period,
    quarter: quarterOf(f.period),
    filingDate: f.filingDate,
    formType: f.formType,
    amendmentType: f.amendmentType,
    holdingsCount: f.holdingsCount,
    totalValueUsd: f.totalValueUsd,
    top10Pct: f.top10Pct ?? 0,
    turnoverPct: f.turnoverPct,
    qoqValuePct: f.qoqValuePct,
  }));
  const latestF = filings[0]!;
  const prevF = filings[1] ?? null;
  const cur = holdings.filter((h) => h.period === latestF.period);
  const prev = prevF ? holdings.filter((h) => h.period === prevF.period) : [];
  const positions = buildPositionDeltas(cur, prev);
  return {
    ...row,
    ciks: meta?.ciks ?? [row.cik],
    history,
    positions,
    actionCounts: countActions(positions),
    totalPeriods: filings.length,
  };
}

export interface ConsensusRow {
  cusip: string;
  issuer: string;
  ticker: string | null;
  holders: number;
  valueUsd: number;
}

/** 大师共识：以全局最新季度为准，普通股多头口径被最多大师持有的标的 */
export async function getGuruConsensus(limit = 12): Promise<{ period: string | null; rows: ConsensusRow[] }> {
  return cached(`gurus:consensus:${limit}`, async () => {
    const { rows } = await db.query<ConsensusRow>(
      `with latest as (
         select slug, max(period_of_report) as period from guru_filings group by slug
       ), gmax as (
         select max(period) as period from latest
       ), cur as (
         select l.slug, h.cusip, h.issuer_name, h.value_usd
         from latest l
         join gmax on l.period = gmax.period
         join guru_holdings h on h.slug = l.slug and h.period_of_report = l.period
         where h.put_call = ''
       ), agg as (
         select cusip, max(issuer_name) as issuer, count(distinct slug)::int as holders, sum(value_usd)::float as "valueUsd"
         from cur group by cusip
       )
       select a.cusip, a.issuer, m.ticker, a.holders, a."valueUsd"
       from agg a left join cusip_map m on m.cusip = a.cusip
       order by a.holders desc, a."valueUsd" desc
       limit $1`,
      [limit],
    );
    const latest = await db.query<{ period: string | null }>("select to_char(max(period_of_report), 'YYYY-MM-DD') as period from guru_filings");
    return { period: latest.rows[0]?.period ?? null, rows };
  });
}
