import type { Point } from "../data/stats.js";

export interface CashFlow {
  date: string;
  /** 正数 = 外部注入账户的现金（入金/定投）；负数 = 取出 */
  amount: number;
}

export interface MetricsOptions {
  /** 外部现金流（与净值曲线同日历）；缺省视为无现金流 */
  flows?: CashFlow[];
  /** 无风险利率序列（年化 %，DGS3MO）；提供时夏普按超额收益计算 */
  riskFree?: Point[];
}

export interface BacktestMetrics {
  /** 时间加权收益率（TWR，累计）：剔除定投入金对净值的机械抬升 */
  totalReturn: number;
  cagr: number;
  maxDrawdown: number;
  sharpe: number;
  /** 年化波动率（日收益标准差 × √252） */
  annualVol: number;
  /** 资金加权收益率（XIRR）：把每笔入金当现金流，投资者实际拿到的年化回报 */
  moneyWeighted: number;
  /** 期末净值（美元，含累计投入） */
  endingValue: number;
  /** 累计外部净投入（美元） */
  contributed: number;
  /** 累计交易成本占平均净值的比例（回测腿填，其他场景可缺省） */
  turnoverPct?: number;
}

/** 把同日多笔现金流合并成 date → 净流入 */
function flowMapOf(flows: CashFlow[] = []): Map<string, number> {
  const m = new Map<string, number>();
  for (const f of flows) m.set(f.date, (m.get(f.date) ?? 0) + f.amount);
  return m;
}

/** 一年的自然日数（CAGR 与 XIRR 共用同一口径） */
const DAYS_PER_YEAR = 365.25;

/**
 * 时间加权指数（起点 = 1）：把每日净值拆成"当日外部现金流 + 市场收益"。
 * 定投是当日收盘按收盘价成交的，入金本身不参与当日涨跌，所以当日收益 =
 * (V_t − F_t) / V_{t-1} − 1（把当日入金从期末净值中剔除）。
 * 原始净值直接算收益率会把每周 $50 入金算成"上涨"，这是旧口径最严重的偏差来源。
 */
export function twrIndex(equity: { date: string; value: number }[], flows: CashFlow[] = []): { date: string; value: number }[] {
  if (!equity.length) return [];
  const flowAt = flowMapOf(flows);
  const out: { date: string; value: number }[] = [{ date: equity[0]!.date, value: 1 }];
  let idx = 1;
  for (let i = 1; i < equity.length; i++) {
    const cur = equity[i]!;
    const prev = equity[i - 1]!;
    const f = flowAt.get(cur.date) ?? 0;
    const r = prev.value > 0 ? (cur.value - f) / prev.value - 1 : 0;
    idx *= 1 + r;
    out.push({ date: cur.date, value: idx });
  }
  return out;
}

function rateLookup(points: Point[] | undefined): (date: string) => number {
  if (!points?.length) return () => 0;
  const map = new Map(points.map((p) => [p.date, p.value]));
  let last = 0;
  const cache = new Map<string, number>();
  return (date: string) => {
    const hit = cache.get(date);
    if (hit !== undefined) return hit;
    const v = map.get(date);
    if (v !== undefined) last = v;
    cache.set(date, last);
    return last;
  };
}

/** 从日频净值曲线计算标准指标（现金流按 TWR 剔除，可选无风险利率算超额夏普） */
export function computeMetrics(
  equity: { date: string; value: number }[],
  opts: MetricsOptions = {},
): BacktestMetrics {
  const empty: BacktestMetrics = {
    totalReturn: 0,
    cagr: 0,
    maxDrawdown: 0,
    sharpe: 0,
    annualVol: 0,
    moneyWeighted: 0,
    endingValue: equity.at(-1)?.value ?? 0,
    contributed: (opts.flows ?? []).reduce((a, f) => a + f.amount, 0),
  };
  const firstPoint = equity[0];
  const lastPoint = equity[equity.length - 1];
  if (!firstPoint || !lastPoint || equity.length < 2) return empty;

  const flows = opts.flows ?? [];
  const flowAt = flowMapOf(flows);
  const twr = twrIndex(equity, flows);
  const totalReturn = (twr.at(-1)?.value ?? 1) - 1;

  const days = daysBetween(firstPoint.date, lastPoint.date);
  const years = days / DAYS_PER_YEAR;
  const cagr = years > 0.25 && totalReturn > -1 ? Math.pow(1 + totalReturn, 1 / years) - 1 : totalReturn;

  let peak = -Infinity;
  let maxDrawdown = 0;
  for (const p of twr) {
    if (p.value > peak) peak = p.value;
    const dd = p.value / peak - 1;
    if (dd < maxDrawdown) maxDrawdown = dd;
  }

  const rfAt = rateLookup(opts.riskFree);
  const rets: number[] = [];
  const excess: number[] = [];
  for (let i = 1; i < twr.length; i++) {
    const r = (twr[i]!.value as number) / (twr[i - 1]!.value as number) - 1;
    rets.push(r);
    excess.push(r - rfAt(twr[i]!.date) / 100 / 252);
  }
  const { mean, std } = meanStd(excess);
  const sharpe = std > 0 ? (mean / std) * Math.sqrt(252) : 0;
  const annualVol = meanStd(rets).std * Math.sqrt(252);

  // XIRR：首日投入 = 首日净值 − 首日外部流入；其后流入记负、期末净值记正
  const cfs: { t: number; amount: number }[] = [];
  const t0 = firstPoint.date;
  const initialCapital = firstPoint.value - (flowAt.get(t0) ?? 0);
  if (initialCapital > 0) cfs.push({ t: 0, amount: -initialCapital });
  for (const f of flows) {
    if (f.date <= t0) continue;
    cfs.push({ t: daysBetween(t0, f.date) / DAYS_PER_YEAR, amount: -f.amount });
  }
  cfs.push({ t: days / DAYS_PER_YEAR, amount: lastPoint.value });
  const moneyWeighted = xirr(cfs);

  const contributed = flows.reduce((a, f) => a + f.amount, 0);
  return {
    totalReturn,
    cagr,
    maxDrawdown,
    sharpe,
    annualVol,
    moneyWeighted,
    endingValue: lastPoint.value,
    contributed,
  };
}

/** XIRR：牛顿失效时退回二分，求解 Σ cf/(1+r)^t = 0（t 以年计） */
export function xirr(cfs: { t: number; amount: number }[]): number {
  if (cfs.length < 2) return 0;
  const npv = (r: number) => cfs.reduce((a, c) => a + c.amount / Math.pow(1 + r, c.t), 0);
  let lo = -0.9999;
  let hi = 1;
  let fLo = npv(lo);
  if (!Number.isFinite(fLo)) {
    lo = -0.99;
    fLo = npv(lo);
  }
  let fHi = npv(hi);
  // 年化口径：短样本的高收益率可能超出 100%，逐次放大上界直到变号
  for (let k = 0; k < 60 && Number.isFinite(fHi) && fLo * fHi > 0 && hi < 1e6; k++) {
    hi *= 2;
    fHi = npv(hi);
  }
  if (!Number.isFinite(fLo) || !Number.isFinite(fHi) || fLo * fHi > 0) return 0;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    const fMid = npv(mid);
    if (Math.abs(fMid) < 1e-10) return mid;
    if (fLo * fMid <= 0) {
      hi = mid;
      fHi = fMid;
    } else {
      lo = mid;
      fLo = fMid;
    }
  }
  return (lo + hi) / 2;
}

export function meanStd(xs: number[]): { mean: number; std: number } {
  const n = xs.length;
  if (n === 0) return { mean: 0, std: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const variance = xs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, n - 1);
  return { mean, std: Math.sqrt(variance) };
}

function daysBetween(a: string, b: string): number {
  return (Date.parse(b) - Date.parse(a)) / 86_400_000;
}

/** 月度收益矩阵：年 → [1~12 月收益率]（基于 TWR 指数，剔除当月入金影响），缺月为 null */
export function monthlyReturns(
  equity: { date: string; value: number }[],
  opts: MetricsOptions = {},
): { year: string; months: (number | null)[] }[] {
  const twr = twrIndex(equity, opts.flows);
  const monthEnd = new Map<string, { date: string; value: number }>();
  for (const p of twr) monthEnd.set(p.date.slice(0, 7), p);
  const keys = [...monthEnd.keys()].sort();
  const byYear = new Map<string, (number | null)[]>();
  let prev: { key: string; value: number } | null = null;
  for (const key of keys) {
    const point = monthEnd.get(key) as { date: string; value: number };
    const year = key.slice(0, 4);
    const mon = Number(key.slice(5, 7)) - 1;
    if (!byYear.has(year)) byYear.set(year, Array<number | null>(12).fill(null));
    const row = byYear.get(year) as (number | null)[];
    if (prev && prev.value > 0) row[mon] = point.value / prev.value - 1;
    prev = { key, value: point.value };
  }
  return [...byYear.entries()].map(([year, months]) => ({ year, months }));
}

/** 滚动年化夏普（window 个交易日，默认 252；基于 TWR 日收益） */
export function rollingSharpe(
  equity: { date: string; value: number }[],
  window = 252,
  opts: MetricsOptions = {},
): { date: string; value: number }[] {
  const twr = twrIndex(equity, opts.flows);
  const out: { date: string; value: number }[] = [];
  const rets: number[] = [];
  const dates: string[] = [];
  const rfAt = rateLookup(opts.riskFree);
  for (let i = 1; i < twr.length; i++) {
    const prev = twr[i - 1]!;
    const cur = twr[i]!;
    if (prev.value <= 0) continue;
    rets.push(cur.value / prev.value - 1 - rfAt(cur.date) / 100 / 252);
    dates.push(cur.date);
  }
  for (let i = window - 1; i < rets.length; i++) {
    const win = rets.slice(i - window + 1, i + 1);
    const { mean, std } = meanStd(win);
    out.push({ date: dates[i] as string, value: std > 0 ? (mean / std) * Math.sqrt(252) : 0 });
  }
  return out;
}
