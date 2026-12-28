import type { Point } from "../data/stats.js";
import { alignToCalendar, percentileRank } from "../data/stats.js";

/**
 * 叠加层：体制档位之外的连续仓位修正。它们不投票、不改体制状态机，
 * 只在体制给出的目标仓位上做乘法——所以消融实验能干净地测出每一层各自的贡献。
 *
 *   波动率目标  realizedVol → multiplier：波动升高自动减仓，回落自动恢复（不杠杆，ceiling ≤ 1）
 *   估值锚      CAPE 滚动百分位 → ±maxTilt 的线性偏移：贵时少买，便宜时多买
 *   新闻情绪    净宽度滚动百分位 → ±maxTilt 的线性偏移：恐慌时多买，亢奋时少买（与估值锚同构）
 */

export interface VolTargetConfig {
  /** 目标年化波动（如 0.15） */
  targetVol: number;
  /** 已实现波动的回看交易日数（21 ≈ 一个月） */
  lookbackDays: number;
  /** multiplier 上下限：不杠杆（ceiling ≤ 1），危机中也保留底仓 */
  floor: number;
  ceiling: number;
}

export interface ValuationConfig {
  /** 最大偏移幅度（0.15 = ±15% 权益仓位） */
  maxTilt: number;
  /** CAPE 百分位的滚动回看年数 */
  lookbackYears: number;
}

export interface SentimentConfig {
  /** 最大偏移幅度（0.1 = ±10% 权益仓位） */
  maxTilt: number;
  /** 净宽度百分位的滚动回看有效读数条数（不是日历天） */
  lookbackDays: number;
  /** 窗口内至少要有这么多条有效读数才出偏移——历史无法回填，序列攒够前引擎按关闭处理 */
  minObs: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 股价序列按日期 step-carry 取值（缺失日沿用最近收盘） */
function carryLookup(points: Point[]): (date: string) => number | undefined {
  const map = new Map(points.map((p) => [p.date, p.value]));
  let last: number | undefined;
  const cache = new Map<string, number | undefined>();
  return (date: string) => {
    if (cache.has(date)) return cache.get(date);
    const v = map.get(date);
    if (v !== undefined) last = v;
    cache.set(date, last);
    return last;
  };
}

/**
 * 波动率目标乘数序列：对每个交易日，用截至当日的等权篮子日收益算 lookback 天已实现波动
 * （年化），乘数 = targetVol / realizedVol，夹在 [floor, ceiling]。
 * 用 step-carry 取价，缺失日不产生伪收益；回看不足时返回 undefined（调用方按 1 处理）。
 */
export function volMultiplierSeries(
  closesByTicker: Map<string, Point[]>,
  calendar: string[],
  cfg: VolTargetConfig,
): (number | undefined)[] {
  const lookups = [...closesByTicker.values()].map(carryLookup);
  const n = lookups.length;
  /** 各标的截至前一交易日的 carried 收盘：等权收益要逐标的的前收，不能直接对价格求和 */
  const prevPrices: (number | undefined)[] = new Array(n).fill(undefined);

  const rets: number[] = []; // 与 calendar 对齐的篮子日收益（前 lookback+1 日为 NaN）
  const out: (number | undefined)[] = [];

  for (let i = 0; i < calendar.length; i++) {
    const curs = lookups.map((l) => l(calendar[i] as string));
    let basketRet: number | undefined;
    // 等权篮子：先逐标的算收益再平均。直接对价格求和取比值是价格加权（道指式），
    // 权重会偏向股价最高的标的，与"等权篮子"的口径和实际持仓方式都不符
    if (n > 0 && curs.every((v) => v !== undefined) && prevPrices.every((v) => v !== undefined && v > 0)) {
      basketRet = lookups.reduce((a, _l, k) => a + (curs[k] as number) / (prevPrices[k] as number) - 1, 0) / n;
    }
    rets.push(basketRet !== undefined ? basketRet : NaN);
    for (let k = 0; k < n; k++) prevPrices[k] = curs[k] ?? prevPrices[k];

    // 滚动窗口：最近 lookbackDays 个有效收益
    if (i < cfg.lookbackDays) {
      out.push(undefined);
      continue;
    }
    const win: number[] = [];
    for (let j = i; j > i - cfg.lookbackDays && j >= 0; j--) {
      const r = rets[j];
      if (r !== undefined && Number.isFinite(r)) win.push(r);
    }
    if (win.length < Math.max(10, cfg.lookbackDays * 0.6)) {
      out.push(undefined);
      continue;
    }
    const mean = win.reduce((a, b) => a + b, 0) / win.length;
    const variance = win.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, win.length - 1);
    const realized = Math.sqrt(variance * 252);
    out.push(realized > 0 ? clamp(cfg.targetVol / realized, cfg.floor, cfg.ceiling) : undefined);
  }
  return out;
}

/**
 * 估值锚偏移序列：CAPE 对每个交易日取"截至当日的最新月度观测"，在滚动 lookbackYears
 * 窗口（不足则用全部可得历史）里算百分位；偏移 = (0.5 − 百分位) × 2 × maxTilt，
 * 连续线性、天然对称——p80 时 ≈ −0.6×maxTilt，p100 才吃满 −maxTilt。
 * 无 CAPE 数据时整个序列为 undefined（估值引擎按关闭处理）。
 */
export function valuationTiltSeries(
  cape: Point[],
  calendar: string[],
  cfg: ValuationConfig,
): (number | undefined)[] {
  if (!cape.length) return calendar.map(() => undefined);
  const maxObs = cfg.lookbackYears * 12;
  // 在「月频」序列上算滚动 240 个月百分位，再 step-carry 到交易日。
  // 旧实现先把月度值展开成日频数组再取 240 个观测——240 个交易日 ≈ 11 个月、
  // 只剩约 10 个月度值，回测里的"20 年估值锚"实际退化成近一年 CAPE 动量。
  const tilts: Point[] = cape.map((p, j) => {
    const hist = cape.slice(Math.max(0, j - maxObs + 1), j + 1).map((x) => x.value);
    const pctile = percentileRank(hist, p.value);
    return { date: p.date, value: clamp((0.5 - pctile) * 2, -1, 1) * cfg.maxTilt };
  });
  return alignToCalendar(tilts, calendar);
}

/**
 * 情绪偏移序列：新闻净宽度读数（0~100，50=中性）对每个交易日取"截至当日的最新读数"，
 * 在最近 lookbackDays 个**有效读数**（按读数条数计，不是 step-carry 后的日历天——
 * 同一条读数在非交易日被重复展开会虚增样本）里算百分位；
 * 偏移 = (0.5 − 百分位) × 2 × maxTilt，与估值锚同构的逆向公式——恐慌（百分位低）加仓，
 * 亢奋（百分位高）减仓。窗口内有效读数不足 minObs 时返回 undefined：历史无法回填，
 * 启用初期整个序列都是 undefined，引擎自然处于关闭态，攒够数据才逐步生效。
 */
export function sentimentTiltSeries(
  readings: Point[],
  calendar: string[],
  cfg: SentimentConfig,
): (number | undefined)[] {
  if (!readings.length) return calendar.map(() => undefined);
  // 按日期去重（同日多条取最后一条）并升序——"有效读数"的唯一定义
  const byDate = new Map<string, number>();
  for (const p of readings) byDate.set(p.date, p.value);
  const dates = [...byDate.keys()].sort();
  const values = dates.map((d) => byDate.get(d) as number);

  const out: (number | undefined)[] = [];
  let ptr = 0; // 截至当日的读数条数
  for (const date of calendar) {
    while (ptr < dates.length && (dates[ptr] as string) <= date) ptr++;
    if (ptr === 0) {
      out.push(undefined);
      continue;
    }
    const from = Math.max(0, ptr - cfg.lookbackDays);
    const hist = values.slice(from, ptr);
    if (hist.length < cfg.minObs) {
      out.push(undefined);
      continue;
    }
    const v = hist[hist.length - 1] as number;
    const pctile = percentileRank(hist, v);
    out.push(clamp((0.5 - pctile) * 2, -1, 1) * cfg.maxTilt);
  }
  return out;
}

/** 组合后的目标权益仓位：体制档位 × 波动率乘数 × (1 + 估值偏移) × (1 + 情绪偏移)，夹在 [0,1] */
export function composeEquityTarget(
  regimeTarget: number,
  volMult: number | undefined,
  tilt: number | undefined,
  sentTilt?: number | undefined,
): number {
  return clamp(regimeTarget * (volMult ?? 1) * (1 + (tilt ?? 0)) * (1 + (sentTilt ?? 0)), 0, 1);
}

/* ---------- 执行器用的"只算最新一天"版本 ---------- */

/**
 * 最新波动率乘数。输入为每只标的最近 lookbackDays+5 个收盘（升序），日期对齐由调用方保证
 * （取各标的共同交易日）；执行器只关心最新读数，不需要整条序列。
 */
export function latestVolMultiplier(
  closesByTicker: Map<string, number[]>,
  cfg: VolTargetConfig,
): number | undefined {
  const n = closesByTicker.size;
  if (n === 0) return undefined;
  const dates = [...closesByTicker.values()].map((a) => a.length);
  const minLen = Math.min(...dates);
  if (minLen < cfg.lookbackDays + 1) return undefined;
  const rets: number[] = [];
  for (let i = minLen - cfg.lookbackDays; i < minLen; i++) {
    let ok = true;
    for (const arr of closesByTicker.values()) {
      const prev = arr[i - 1];
      const cur = arr[i];
      if (prev === undefined || cur === undefined || prev <= 0) {
        ok = false;
        break;
      }
    }
    // 等权：逐标的收益取平均（对价格求和取比值是价格加权，权重偏向高价股）
    if (ok) {
      let acc = 0;
      for (const arr of closesByTicker.values()) acc += (arr[i] as number) / (arr[i - 1] as number) - 1;
      rets.push(acc / n);
    }
  }
  if (rets.length < Math.max(10, cfg.lookbackDays * 0.6)) return undefined;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, rets.length - 1);
  const realized = Math.sqrt(variance * 252);
  return realized > 0 ? clamp(cfg.targetVol / realized, cfg.floor, cfg.ceiling) : undefined;
}

/** 最新估值偏移：用全部可得 CAPE 历史（截断到 lookbackYears） */
export function latestValuationTilt(cape: Point[], cfg: ValuationConfig, asOf?: string): number | undefined {
  // asOf：只使用 availability date ≤ asOf 的观测（loadCape 已把月度观测右移到次月 1 日）
  const avail = asOf ? cape.filter((p) => p.date <= asOf) : cape;
  if (!avail.length) return undefined;
  const hist = avail.slice(-cfg.lookbackYears * 12);
  const pctile = percentileRank(hist.map((p) => p.value), hist.at(-1)?.value ?? 0);
  return clamp((0.5 - pctile) * 2, -1, 1) * cfg.maxTilt;
}

/** 最新情绪偏移：最近 lookbackDays 条有效读数；不足 minObs 返回 undefined（攒数据期） */
export function latestSentimentTilt(readings: Point[], cfg: SentimentConfig, asOf?: string): number | undefined {
  const avail = (asOf ? readings.filter((p) => p.date <= asOf) : readings).slice().sort((a, b) => a.date.localeCompare(b.date));
  if (!avail.length) return undefined;
  // 按日期去重（同日多条取最后一条），与序列版同口径
  const byDate = new Map<string, number>();
  for (const p of avail) byDate.set(p.date, p.value);
  const values = [...byDate.values()];
  const hist = values.slice(-cfg.lookbackDays);
  if (hist.length < cfg.minObs) return undefined;
  const pctile = percentileRank(hist, hist[hist.length - 1] ?? 0);
  return clamp((0.5 - pctile) * 2, -1, 1) * cfg.maxTilt;
}
