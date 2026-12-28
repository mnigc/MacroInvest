/**
 * 大师持仓（SEC Form 13F）持久层：sync-holdings 脚本写入，web 端只读。
 */
import { getPool, withTransaction } from "./index.js";
import { median, unitFactorForRatio, type ParsedHolding } from "../holdings/parse.js";
import { quarterTurnover, top10Share, type HoldingLike } from "../holdings/metrics.js";

export interface GuruConfig {
  slug: string;
  ciks: string[];
  name: string;
  nameZh?: string;
  principal: string;
  principalZh?: string;
  style: string;
}

export async function upsertGuru(g: GuruConfig, sortOrder: number): Promise<void> {
  await getPool().query(
    `insert into gurus (slug, ciks, name, name_zh, principal, principal_zh, style, sort_order, updated_at)
     values ($1, $2::text[], $3, $4, $5, $6, $7, $8, now())
     on conflict (slug) do update set
       ciks = excluded.ciks, name = excluded.name, name_zh = excluded.name_zh,
       principal = excluded.principal, principal_zh = excluded.principal_zh,
       style = excluded.style, sort_order = excluded.sort_order, updated_at = now()`,
    [g.slug, g.ciks, g.name, g.nameZh ?? null, g.principal, g.principalZh ?? null, g.style, sortOrder],
  );
}

export interface GuruFilingRecord {
  slug: string;
  period: string;
  accession: string;
  cik: string;
  formType: string;
  filingDate: string;
  amendmentType: string | null;
  managerName: string | null;
  holdingsCount: number;
  totalValueUsd: number;
  sourceUrl: string;
}

/** 整期替换：同一 (slug, period) 先删旧持仓再写新快照，事务保证不留半成品 */
export async function replaceGuruPeriod(filing: GuruFilingRecord, holdings: ParsedHolding[]): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(`insert into guru_filings
        (slug, period_of_report, accession, cik, form_type, filing_date, amendment_type, manager_name,
         holdings_count, total_value_usd, value_unit_factor, source_url, fetched_at)
      values ($1, $2::date, $3, $4, $5, $6::date, $7, $8, $9, $10, 1, $11, now())
      on conflict (slug, period_of_report) do update set
        accession = excluded.accession, cik = excluded.cik, form_type = excluded.form_type,
        filing_date = excluded.filing_date, amendment_type = excluded.amendment_type,
        manager_name = excluded.manager_name, holdings_count = excluded.holdings_count,
        total_value_usd = excluded.total_value_usd, value_unit_factor = 1,
        source_url = excluded.source_url, fetched_at = now()`, [
      filing.slug,
      filing.period,
      filing.accession,
      filing.cik,
      filing.formType,
      filing.filingDate,
      filing.amendmentType,
      filing.managerName,
      filing.holdingsCount,
      filing.totalValueUsd,
      filing.sourceUrl,
    ]);
    await client.query("delete from guru_holdings where slug = $1 and period_of_report = $2::date", [
      filing.slug,
      filing.period,
    ]);
    const CHUNK = 500; // 每行 8 参数 = 4000，远低于 65535 上限
    for (let i = 0; i < holdings.length; i += CHUNK) {
      const chunk = holdings.slice(i, i + CHUNK);
      const values: unknown[] = [];
      const tuples = chunk.map((h, j) => {
        values.push(filing.slug, filing.period, h.cusip, h.putCall, h.issuerName, h.titleOfClass, h.valueUsd, h.shares, h.shareType);
        const b = j * 9;
        return `($${b + 1}, $${b + 2}::date, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9})`;
      });
      await client.query(
        `insert into guru_holdings (slug, period_of_report, cusip, put_call, issuer_name, title_of_class, value_usd, shares, share_type)
         values ${tuples.join(",")}`,
        values,
      );
    }
  });
}

export interface UnitFix {
  slug: string;
  period: string;
  factor: number;
  /** 该期 filing 隐含价 ÷ 同季其他管理人隐含价中位数 的中位数（≈1 正常，≈0.001 千美元，≈1000 美元填错） */
  ratio: number;
  /** 参与判定的重叠 CUSIP 数 */
  overlap: number;
}

/**
 * 单位错配校正：2023-01-03 起 13F 应以美元计，但仍有少量 filing 沿用千美元（反之亦有）。
 * 判据 = 同一报告期内，该 filing 普通股多头行的隐含价（value ÷ shares）与**其他管理人**对同一 CUSIP
 * 的隐含价中位数之比；比值 ≈0.001 → 整期 ×1000，≈1000 → 整期 ÷1000。
 * 全部持股按同一 filing 缩放（同一份表单位一致），并记录 value_unit_factor 供审计。
 */
export async function fixValueUnits(): Promise<UnitFix[]> {
  const { rows } = await getPool().query<{ slug: string; period: string; cusip: string; shares: number; valueUsd: number }>(
    `select slug, to_char(period_of_report, 'YYYY-MM-DD') as period, cusip, shares, value_usd as "valueUsd"
     from guru_holdings
     where put_call = '' and share_type = 'SH' and shares > 0 and value_usd > 0`,
  );
  const prices = new Map<string, Map<string, number>>(); // `${period}|${cusip}` → slug → price
  const filingRows = new Map<string, { slug: string; period: string; cusip: string; price: number }[]>();
  for (const r of rows) {
    const price = r.valueUsd / r.shares;
    const pk = `${r.period}|${r.cusip}`;
    let m = prices.get(pk);
    if (!m) prices.set(pk, (m = new Map()));
    m.set(r.slug, price);
    const fk = `${r.slug}|${r.period}`;
    const list = filingRows.get(fk);
    const item = { slug: r.slug, period: r.period, cusip: r.cusip, price };
    if (list) list.push(item);
    else filingRows.set(fk, [item]);
  }
  const fixes: UnitFix[] = [];
  for (const list of filingRows.values()) {
    const ratios: number[] = [];
    for (const it of list) {
      const others = prices.get(`${it.period}|${it.cusip}`);
      if (!others || others.size < 3) continue; // 至少 3 位管理人持有才有可信参照
      const ref = median([...others.entries()].filter(([slug]) => slug !== it.slug).map(([, p]) => p));
      if (ref && ref > 0) ratios.push(it.price / ref);
    }
    if (ratios.length < 3) continue;
    const ratio = median(ratios);
    if (ratio === null) continue;
    const factor = unitFactorForRatio(ratio);
    if (factor === null) continue;
    fixes.push({ slug: list[0]!.slug, period: list[0]!.period, factor, ratio, overlap: ratios.length });
  }
  for (const f of fixes) {
    await withTransaction(async (client) => {
      await client.query(`update guru_holdings set value_usd = value_usd * $3 where slug = $1 and period_of_report = $2::date`, [f.slug, f.period, f.factor]);
      await client.query(`update guru_filings set total_value_usd = total_value_usd * $3, value_unit_factor = $3 where slug = $1 and period_of_report = $2::date`, [f.slug, f.period, f.factor]);
    });
  }
  return fixes;
}

/** 重算并写入每期派生指标（top10_pct / turnover_pct / qoq_value_pct）——必须在 fixValueUnits 之后跑 */
export async function refreshGuruMetrics(): Promise<{ slug: string; periods: number }[]> {
  const db = getPool();
  const { rows: guruRows } = await db.query<{ slug: string }>("select slug from gurus order by sort_order");
  const out: { slug: string; periods: number }[] = [];
  for (const { slug } of guruRows) {
    const { rows } = await db.query<{ period: string; cusip: string; putCall: string; shares: number; valueUsd: number }>(
      `select to_char(period_of_report, 'YYYY-MM-DD') as period, cusip, put_call as "putCall", shares, value_usd as "valueUsd"
       from guru_holdings where slug = $1 order by period_of_report desc, value_usd desc`,
      [slug],
    );
    if (!rows.length) continue;
    const byPeriod = new Map<string, HoldingLike[]>();
    for (const r of rows) {
      const list = byPeriod.get(r.period);
      if (list) list.push(r);
      else byPeriod.set(r.period, [r]);
    }
    const periods = [...byPeriod.keys()]; // desc
    const values: unknown[] = [];
    const tuples = periods.map((p, i) => {
      const cur = byPeriod.get(p) as HoldingLike[];
      const prevPeriod = periods[i + 1];
      const prev = prevPeriod ? (byPeriod.get(prevPeriod) as HoldingLike[]) : [];
      const total = cur.reduce((s, r) => s + r.valueUsd, 0);
      const prevTotal = prev.reduce((s, r) => s + r.valueUsd, 0);
      const qoq = prevTotal > 0 ? total / prevTotal - 1 : null;
      values.push(p, top10Share(cur), quarterTurnover(cur, prev), qoq);
      const b = i * 4;
      return `($${b + 1}::date, $${b + 2}::double precision, $${b + 3}::double precision, $${b + 4}::double precision)`;
    });
    await db.query(
      `update guru_filings f
       set top10_pct = v.top10, turnover_pct = v.turnover, qoq_value_pct = v.qoq
       from (values ${tuples.join(",")}) as v(period, top10, turnover, qoq)
       where f.slug = $${periods.length * 4 + 1} and f.period_of_report = v.period`,
      [...values, slug],
    );
    out.push({ slug, periods: periods.length });
  }
  return out;
}

/** 尚未映射的 CUSIP，按累计市值降序（先给重仓股映射代码，预算有限时收益最大） */
export async function unmappedCusips(limit: number): Promise<string[]> {
  const { rows } = await getPool().query<{ cusip: string }>(
    `select h.cusip, sum(h.value_usd) as v
     from guru_holdings h
     where not exists (select 1 from cusip_map m where m.cusip = h.cusip)
     group by h.cusip
     order by v desc
     limit $1`,
    [limit],
  );
  return rows.map((r) => r.cusip);
}

export interface CusipMapRecord {
  cusip: string;
  ticker: string | null;
  name: string | null;
  exchange: string | null;
  securityType: string | null;
  /** mapped = OpenFIGI 有返回；unmapped = 明确查无结果（避免每轮重查） */
  status: "mapped" | "unmapped";
}

export async function saveCusipMap(rows: CusipMapRecord[]): Promise<void> {
  if (!rows.length) return;
  const db = getPool();
  const values: unknown[] = [];
  const tuples = rows.map((r, i) => {
    values.push(r.cusip, r.ticker, r.name, r.exchange, r.securityType, r.status);
    const b = i * 6;
    return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, 'openfigi', now())`;
  });
  await db.query(
    `insert into cusip_map (cusip, ticker, name, exchange, security_type, status, source, updated_at)
     values ${tuples.join(",")}
     on conflict (cusip) do update set ticker = excluded.ticker, name = excluded.name,
       exchange = excluded.exchange, security_type = excluded.security_type,
       status = excluded.status, source = 'openfigi', updated_at = now()`,
    values,
  );
}

export interface CusipSeedRow {
  cusip: string;
  ticker: string;
}

/**
 * 本地 CUSIP→ticker 种子表回填（data/cusip_tickers.csv，源自 edgartools 打包的 ct.pq，MIT）。
 * 只补空缺：已由 OpenFIGI 映射（status='mapped'）的行不动；缺失行或此前标为 unmapped 的行写为 mapped，
 * source 记 'edgartools' 供审计。返回实际插入/更新的行数。
 */
export async function applyCusipSeed(rows: CusipSeedRow[]): Promise<number> {
  if (!rows.length) return 0;
  const db = getPool();
  let updated = 0;
  const CHUNK = 1000;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const values: unknown[] = [];
    const tuples = chunk.map((r, j) => {
      values.push(r.cusip, r.ticker);
      const b = j * 2;
      return `($${b + 1}, $${b + 2}, 'mapped', 'edgartools', now())`;
    });
    const res = await db.query(
      `insert into cusip_map (cusip, ticker, status, source, updated_at)
       values ${tuples.join(",")}
       on conflict (cusip) do update set ticker = excluded.ticker, status = 'mapped',
         source = 'edgartools', updated_at = now()
       where cusip_map.status <> 'mapped'`,
      values,
    );
    updated += res.rowCount ?? 0;
  }
  return updated;
}
