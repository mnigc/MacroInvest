/**
 * 13F 派生指标（纯函数，同步脚本落库用；web/src/lib/guru.ts 内有一份同口径实现供读侧现算）。
 */

export interface HoldingLike {
  cusip: string;
  putCall: string;
  valueUsd: number;
  shares: number;
}

/** 前十大持仓市值占组合比重 */
export function top10Share(rows: HoldingLike[]): number {
  if (!rows.length) return 0;
  const total = rows.reduce((s, r) => s + r.valueUsd, 0);
  if (total <= 0) return 0;
  const top = [...rows]
    .sort((a, b) => b.valueUsd - a.valueUsd)
    .slice(0, 10)
    .reduce((s, r) => s + r.valueUsd, 0);
  return top / total;
}

/**
 * 季度换手（单边）= 0.5 × Σ|本季权重 − 上季权重（按本季价重估）|。
 * 上季股数按本季隐含价（value ÷ shares）重估，剔除价格漂移；已清仓的按上季自身价。
 */
export function quarterTurnover(cur: HoldingLike[], prev: HoldingLike[]): number | null {
  if (!cur.length || !prev.length) return null;
  const keyOf = (r: HoldingLike) => `${r.cusip}|${r.putCall}`;
  const curTotal = cur.reduce((s, r) => s + r.valueUsd, 0);
  if (curTotal <= 0) return null;
  const curMap = new Map(cur.map((r) => [keyOf(r), r]));
  const prevRevalued = new Map<string, number>();
  let prevTotal = 0;
  for (const p of prev) {
    const c = curMap.get(keyOf(p));
    const price = c && c.shares > 0 ? c.valueUsd / c.shares : p.shares > 0 ? p.valueUsd / p.shares : 0;
    const v = p.shares * price;
    prevRevalued.set(keyOf(p), v);
    prevTotal += v;
  }
  if (prevTotal <= 0) return null;
  let diff = 0;
  for (const c of cur) diff += Math.abs(c.valueUsd / curTotal - (prevRevalued.get(keyOf(c)) ?? 0) / prevTotal);
  for (const [k, v] of prevRevalued) if (!curMap.has(k)) diff += Math.abs(v / prevTotal);
  return Math.min(1, Math.max(0, 0.5 * diff));
}
