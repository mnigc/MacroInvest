import type { RegimePoint } from "../strategy/regime.js";
import type { TradeDriver } from "../strategy/drivers.js";
import { composeEquityTarget } from "../strategy/overlays.js";
import { isWeeklyDcaDay } from "../data/schedule.js";
import type { Point } from "../data/stats.js";
import type { CashFlow } from "./metrics.js";

/**
 * 组合回测：与纸面执行器共用同一套目标权重合成逻辑。
 *
 * 目标仓位四层合成：体制档位（含 Sahm 门）× 波动率乘数 × (1+估值偏移) × (1+情绪偏移)，
 * 个股层再叠加财报缩放；每层引擎可独立开关——消融实验据此测出每一层的贡献。
 *
 * 防止前视偏差：T 日收盘算出的信号只用于 T+1 交易日收盘成交（decision = 前一日），
 * 与纸面执行器"用上一交易日信号、按最新收盘价成交"同一口径。
 *
 * 成本模型（逐笔，不再是一刀切常数）：bps = 半价差 + impactCoef × √(名义额/ADV20)，
 * 财报窗口内成交乘 earningsMult（事件前后价差走阔）；无 ADV 数据时退回 flatBps。
 * 基准腿按同一模型计费，两腿待遇一致。
 *
 * 现金计息：现金筒按 DGS3MO 日频计息（年化/365，按距上一交易日的自然日数复利，
 * 周末与假日不丢息），策略腿与两条基准腿同待遇——不计息会系统性惩罚 risk-off 期，
 * 等于低估策略的核心卖点。
 *
 * 现金流：三条腿收到完全相同的外部注入（初始 startCash + 每周五 dcaUsdt；
 * 周五休市则顺延到该周最后一个交易日），逐日记录 flows，指标用 TWR 剔除入金对
 * 净值曲线的机械抬升。
 *
 * 基准三条：① 策略同篮子买入持有（首日等权买入永不调仓）；② 60/40（60% 篮子每月初
 * 再平衡 + 40% 现金计息）——后者是"最省事的替代方案"，策略必须连它一起赢；
 * ③ 额外对照基准（extraBenchmarks，如 ETF 等权买入持有），不参与策略交易，只同现金流记账。
 */

export interface CostModel {
  /** 半价差（基点，单边） */
  halfSpreadBps: number;
  /** 冲击系数：impactBps = impactCoef × √(名义额 / ADV$) × 10⁴ */
  impactCoef: number;
  /** 无 ADV 数据时的退回单边成本（基点） */
  flatBps: number;
  /** 财报窗口内成交的成本放大倍数 */
  earningsMult: number;
}

export interface EngineToggles {
  dca: boolean;
  regime: boolean;
  volTarget: boolean;
  valuation: boolean;
  sentiment: boolean;
  drift: boolean;
  earnings: boolean;
}

/** 额外对照基准腿（如 ETF 等权买入持有）：不参与策略目标/交易，只按同现金流独立记账 */
export interface ExtraBenchmark {
  /** 结果中的键名（如 etfBenchmark） */
  key: string;
  label: string;
  tickers: string[];
  /** 该腿各标的价格（按 ticker）；与策略篮子闭包分离 */
  closes: Map<string, Point[]>;
  advDollars?: Map<string, Point[]>;
}

export interface BacktestConfig {
  tickers: string[];
  startCash: number;
  dcaUsdt: number; // 每周五注入；0 = 关闭定投
  driftThresholdPp: number;
  minTradeUsdt: number;
  cost: CostModel;
  engines: EngineToggles;
  /** 波动率乘数序列（与日历对齐）；关闭或数据缺失时按 1 处理 */
  volMult?: (number | undefined)[];
  /** 估值偏移序列（与日历对齐）；关闭或无 CAPE 时按 0 处理 */
  tilt?: (number | undefined)[];
  /** 情绪偏移序列（与日历对齐）；关闭或读数不足 minObs 时按 0 处理 */
  sentTilt?: (number | undefined)[];
  /** 波动率/估值/情绪乘数相对上次调仓的变化超过该百分点数才触发调仓并记驱动 */
  volTriggerPp: number;
  valueTriggerPp: number;
  sentTriggerPp: number;
  /** 财报引擎：窗口与缩放，以及全部历史财报日 */
  earnings: { daysBefore: number; daysAfter: number; scale: number };
  earningsByTicker: Map<string, string[]>;
  /** 现金年化利率序列（%，DGS3MO），按日 step-carry；缺失则不计息 */
  cashRate?: Point[];
  /** 每只标的的 ADV（美元，ADV20 = 近 20 个交易日 成交量×收盘 的均值），与日历同频 */
  advDollars?: Map<string, Point[]>;
  /** 额外对照基准（可选）：与策略腿同现金流、同成本模型、同现金计息 */
  extraBenchmarks?: ExtraBenchmark[];
}

export interface Trade {
  date: string;
  ticker: string;
  unitsDelta: number;
  notionalUsdt: number;
  /** 该笔计提的单边成本（美元）——成本归因从这里来 */
  costUsd: number;
  /** 触发本笔调仓的全部引擎（周五恰逢体制切换时两者皆记） */
  drivers: TradeDriver[];
}

export interface ExtraBenchmarkResult {
  key: string;
  label: string;
  tickers: string[];
  equity: { date: string; value: number }[];
  flows: CashFlow[];
}

/**
 * 组合内单只标的的盈亏快照（收益口径与组合层一致，不含闲置现金利息）：
 *  累计买入 = Σ 买入名义额 + 买入成本；累计卖出 = Σ 卖出名义额 − 卖出成本；
 *  盈亏 = 期末市值 + 累计卖出 − 累计买入；收益率 = 盈亏 / 累计买入。
 * 所有标的盈亏之和 = 组合净值 − 累计投入 − 现金利息，可直接与组合层数字对账。
 */
export interface PositionStat {
  ticker: string;
  units: number;
  price: number;
  value: number;
  weight: number;
  bought: number;
  sold: number;
  pnl: number;
  /** 累计买入为 0 时（从未成交）为 null */
  returnPct: number | null;
  fills: number;
}

export interface BacktestResult {
  calendar: string[];
  strategyEquity: { date: string; value: number }[];
  benchmarkEquity: { date: string; value: number }[];
  benchmark6040Equity: { date: string; value: number }[];
  /** 额外对照基准结果（按 key 索引）；未配置时为空对象 */
  extraBenchmarks: Record<string, ExtraBenchmarkResult>;
  /** 各腿的外部现金流（逐日注入额，正数=流入）——指标 TWR 与 XIRR 的输入 */
  flows: { strategy: CashFlow[]; benchmark: CashFlow[]; benchmark6040: CashFlow[] };
  trades: Trade[];
  regimeDays: Record<string, number>;
  finalWeights: Record<string, number>;
  /** 组合内每只标的的期末持仓与累计盈亏（按期末市值降序） */
  positions: PositionStat[];
  /** 策略腿累计交易成本（美元） */
  costsPaid: number;
  /** 每日合成目标仓位（含全部叠加层，按当日决策生效）——消融归因与目标复现用 */
  targetSeries: { date: string; value: number }[];
}

/** 价格序列按日期 step-carry 取值（缺失日沿用最近收盘） */
function carryLookup(points: { date: string; value: number }[]): (date: string) => number | undefined {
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

export function runBacktest(
  prices: Map<string, { date: string; value: number }[]>,
  regimeTimeline: RegimePoint[],
  cfg: BacktestConfig,
): BacktestResult {
  const calendar = regimeTimeline.map((p) => p.date);
  const lookup = new Map([...prices].map(([t, pts]) => [t, carryLookup(pts)]));
  const advAt = new Map([...(cfg.advDollars ?? [])].map(([t, pts]) => [t, carryLookup(pts)]));
  const cashRateAt = cfg.cashRate?.length ? carryLookup(cfg.cashRate) : undefined;

  let cash = cfg.startCash;
  const units = new Map<string, number>(cfg.tickers.map((t) => [t, 0]));
  const trades: Trade[] = [];
  const strategyEquity: { date: string; value: number }[] = [];
  const benchmarkEquity: { date: string; value: number }[] = [];
  const benchmark6040Equity: { date: string; value: number }[] = [];
  const flows: BacktestResult["flows"] = { strategy: [], benchmark: [], benchmark6040: [] };
  const regimeDays: Record<string, number> = {};
  const targetSeries: { date: string; value: number }[] = [];
  let prevRegime: string | null = null;
  let prevGate = false;
  let totalCosts = 0;
  // 逐标的现金流水：累计买入（含买入成本）/ 累计卖出（扣卖出成本）/ 成交笔数
  const positionFlows = new Map<string, { bought: number; sold: number; fills: number }>(
    cfg.tickers.map((t) => [t, { bought: 0, sold: 0, fills: 0 }]),
  );

  // 额外对照基准（如 ETF 等权买入持有）：独立账本，不参与策略目标与调仓
  interface ExtraState {
    key: string;
    label: string;
    tickers: string[];
    priceOf: (t: string, d: string) => number | undefined;
    advOf: (t: string, d: string) => number | undefined;
    units: Map<string, number>;
    cash: number;
    seeded: boolean;
    equity: { date: string; value: number }[];
    flows: CashFlow[];
  }
  const extras: ExtraState[] = (cfg.extraBenchmarks ?? []).map((eb) => {
    const priceLookups = new Map([...eb.closes].map(([t, pts]) => [t, carryLookup(pts)]));
    const advLookups = new Map([...(eb.advDollars ?? [])].map(([t, pts]) => [t, carryLookup(pts)]));
    return {
      key: eb.key,
      label: eb.label,
      tickers: [...eb.tickers],
      priceOf: (t, d) => {
        const px = priceLookups.get(t)?.(d);
        return px !== undefined && px > 0 ? px : undefined;
      },
      advOf: (t, d) => advLookups.get(t)?.(d),
      units: new Map(eb.tickers.map((t) => [t, 0])),
      cash: cfg.startCash,
      seeded: false,
      equity: [],
      flows: [],
    };
  });

  // 基准腿 ①：首日等权建仓，之后每周 DCA 等权加买，永不调仓
  const benchUnits = new Map<string, number>(cfg.tickers.map((t) => [t, 0]));
  let benchCash = cfg.startCash;
  let benchSeeded = false;

  // 基准腿 ②：60/40，与策略腿同样的外部注入；每月首个交易日再平衡到 60/40，40% 现金计息
  const b40Units = new Map<string, number>(cfg.tickers.map((t) => [t, 0]));
  // 初始资金从第 0 天起就在账本里（不再等建仓日临时注入，避免首日无价时净值跳变）
  let b40Cash = cfg.startCash;
  let b40Seeded = false;
  let lastMonth = "";
  let prevDate: string | undefined;

  // 上次调仓时点的叠加层读数：驱动归因的比较基准
  let volMultAtRebalance: number | undefined;
  let tiltAtRebalance: number | undefined;
  let sentTiltAtRebalance: number | undefined;
  let anyTradeYet = false;

  /** 单边成本率：给定 ADV 下算半价差 + √冲击，财报窗口放大；无 ADV → flatBps */
  const costBpsOf = (adv: number | undefined, notional: number, inEarningsWindow: boolean): number => {
    let bps = adv !== undefined && adv > 0 ? cfg.cost.halfSpreadBps + cfg.cost.impactCoef * Math.sqrt(notional / adv) * 10_000 : cfg.cost.flatBps;
    if (inEarningsWindow) bps *= cfg.cost.earningsMult;
    return bps / 10_000;
  };
  const costRateOf = (t: string, date: string, notional: number, inEarningsWindow: boolean): number =>
    costBpsOf(advAt.get(t)?.(date), notional, inEarningsWindow);

  const priceOf = (t: string, d: string): number | undefined => {
    const px = lookup.get(t)?.(d);
    return px !== undefined && px > 0 ? px : undefined;
  };

  const equityOf = (d: string, u: Map<string, number>, cashAmount: number): number => {
    let v = cashAmount;
    for (const t of cfg.tickers) v += (u.get(t) ?? 0) * (priceOf(t, d) ?? 0);
    return v;
  };

  /** 财报窗口判断：日期落在某财报日前 N ~ 后 M 天内 */
  const inEarningsWindow = (t: string, date: string): boolean => {
    if (!cfg.engines.earnings) return false;
    const dates = cfg.earningsByTicker.get(t);
    if (!dates?.length) return false;
    const now = Date.parse(date);
    for (const d of dates) {
      const diff = Math.round((Date.parse(d) - now) / 86_400_000);
      if (diff >= -cfg.earnings.daysAfter && diff <= cfg.earnings.daysBefore) return true;
    }
    return false;
  };

  /** 用给定现金把基准腿 ① 等权买入（扣逐笔成本，不透支） */
  const buyEqualWeight = (u: Map<string, number>, date: string, amount: number): void => {
    if (amount <= 0) return;
    const pxs = cfg.tickers.map((t) => priceOf(t, date));
    if (!pxs.every((px) => px !== undefined)) return;
    const rates = cfg.tickers.map((t) => costRateOf(t, date, amount / cfg.tickers.length, false));
    const denom = cfg.tickers.reduce((a, _t, k) => a + 1 + (rates[k] as number), 0);
    const per = amount / denom;
    cfg.tickers.forEach((t, k) => u.set(t, (u.get(t) ?? 0) + per / (pxs[k] as number)));
  };

  /**
   * 额外对照基准等权买入：在当前有价的标的上均分（缺价/未上市的不占份额，现金留到下一个有价日再投）。
   * 与基准腿 ① 同一逐笔成本模型；ETF 无财报事件，不套 earningsMult。
   */
  const buyExtra = (eb: ExtraState, date: string, amount: number): void => {
    if (amount <= 0) return;
    const avail = eb.tickers
      .map((t) => ({ t, px: eb.priceOf(t, date) }))
      .filter((x): x is { t: string; px: number } => x.px !== undefined);
    if (!avail.length) return;
    const per = amount / avail.length;
    const rates = avail.map(({ t }) => costBpsOf(eb.advOf(t, date), per, false));
    const denom = rates.reduce((a, r) => a + 1 + r, 0);
    const unit = amount / denom;
    avail.forEach(({ t, px }) => eb.units.set(t, (eb.units.get(t) ?? 0) + unit / px));
    eb.cash -= amount;
  };
  const extraEquityOf = (eb: ExtraState, date: string): number => {
    let v = eb.cash;
    for (const t of eb.tickers) {
      const u = eb.units.get(t) ?? 0;
      if (u) v += u * (eb.priceOf(t, date) ?? 0);
    }
    return v;
  };

  for (let i = 0; i < calendar.length; i++) {
    const date = calendar[i];
    const regimePoint = regimeTimeline[i];
    if (date === undefined || regimePoint === undefined) continue;

    // ---- 现金计息（三腿同待遇；无利率数据则跳过）----
    // 按自然日间隔复利：一年 252 个交易日只乘 252 次、却按 /365 计日息，会白丢约 31% 的利息
    const annualRate = cashRateAt?.(date);
    const elapsedDays = prevDate ? (Date.parse(date) - Date.parse(prevDate)) / 86_400_000 : 0;
    prevDate = date;
    if (annualRate !== undefined && annualRate > 0 && elapsedDays > 0) {
      const factor = Math.pow(1 + annualRate / 100 / 365, elapsedDays);
      if (cash > 0) cash *= factor;
      if (benchCash > 0) benchCash *= factor;
      if (b40Cash > 0) b40Cash *= factor;
      for (const eb of extras) if (eb.cash > 0) eb.cash *= factor;
    }

    const month = date.slice(0, 7);
    const newMonth = month !== lastMonth;
    lastMonth = month;

    // ---- 外部现金流：三条腿在定投日收到完全相同的注入（周五休市则前补到本周最后交易日）----
    const dcaToday = cfg.engines.dca && cfg.dcaUsdt > 0 && isWeeklyDcaDay(date, calendar[i + 1]);
    if (dcaToday) {
      cash += cfg.dcaUsdt;
      benchCash += cfg.dcaUsdt;
      b40Cash += cfg.dcaUsdt;
      flows.strategy.push({ date, amount: cfg.dcaUsdt });
      flows.benchmark.push({ date, amount: cfg.dcaUsdt });
      flows.benchmark6040.push({ date, amount: cfg.dcaUsdt });
      for (const eb of extras) {
        eb.cash += cfg.dcaUsdt;
        eb.flows.push({ date, amount: cfg.dcaUsdt });
      }
    }

    // ---- 基准腿 ①：首日等权建仓 + 每周五等权加买，同成本模型 ----
    if (!benchSeeded) {
      if (cfg.tickers.every((t) => priceOf(t, date) !== undefined)) {
        buyEqualWeight(benchUnits, date, benchCash);
        benchCash = 0;
        benchSeeded = true;
      }
    } else if (dcaToday) {
      buyEqualWeight(benchUnits, date, benchCash);
      benchCash = 0;
    }

    // ---- 基准腿 ②：60/40，首日按 60/40 建仓，每月初把股票腿拉回 60%，同成本模型 ----
    if (!b40Seeded) {
      if (cfg.tickers.every((t) => priceOf(t, date) !== undefined)) {
        const targetStock = b40Cash * 0.6;
        const per = targetStock / cfg.tickers.length;
        cfg.tickers.forEach((t, k) => b40Units.set(t, per / (priceOf(t, date) as number)));
        // 逐笔成本从股票腿扣：按 3 腿平均成本近似会低估现金，这里直接按名义额计费
        const cost = cfg.tickers.reduce((a, t) => a + costRateOf(t, date, per, false) * per, 0);
        b40Cash -= targetStock + cost;
        b40Seeded = true;
      }
    } else if (newMonth) {
      const eq = equityOf(date, b40Units, b40Cash);
      const targetStock = eq * 0.6;
      for (const [k, t] of cfg.tickers.entries()) {
        const px = priceOf(t, date);
        if (!px) continue;
        const delta = targetStock / cfg.tickers.length - (b40Units.get(t) ?? 0) * px;
        if (Math.abs(delta) < cfg.minTradeUsdt) continue;
        const rate = costRateOf(t, date, Math.abs(delta), false);
        b40Units.set(t, (b40Units.get(t) ?? 0) + delta / px);
        b40Cash -= delta * (1 + (delta > 0 ? rate : -rate));
      }
    }

    // ---- 额外对照基准：首次有价日等权建仓（含现金），之后每个定投日等权加买，永不调仓 ----
    for (const eb of extras) {
      if (!eb.seeded) {
        if (eb.tickers.some((t) => eb.priceOf(t, date) !== undefined)) {
          buyExtra(eb, date, eb.cash);
          eb.seeded = true;
        }
      } else if (dcaToday) {
        buyExtra(eb, date, eb.cash);
      }
    }

    // ---- 策略腿：T 日信号 → T+1 交易（decision = 前一交易日的数据，杜绝同日收盘前视）----
    const decision =
      i >= 1
        ? (() => {
            const d = i - 1;
            const rp = regimeTimeline[d];
            if (!rp) return null;
            return {
              rp,
              volMult: cfg.engines.volTarget ? cfg.volMult?.[d] : undefined,
              tilt: cfg.engines.valuation ? cfg.tilt?.[d] : undefined,
              sentTilt: cfg.engines.sentiment ? cfg.sentTilt?.[d] : undefined,
            };
          })()
        : null;

    const regimeTarget = decision ? (cfg.engines.regime ? decision.rp.equityTarget : 1) : 0;
    const equityTarget = decision
      ? composeEquityTarget(regimeTarget, decision.volMult, decision.tilt, decision.sentTilt)
      : 0;
    targetSeries.push({ date, value: equityTarget });

    const equity = equityOf(date, units, cash);
    const perTickerTarget = equityTarget / cfg.tickers.length;
    const volMult = decision?.volMult;
    const tilt = decision?.tilt;
    const sentTilt = decision?.sentTilt;

    // ---- 触发判断 ----
    const batchDrivers: TradeDriver[] = [];
    if (!anyTradeYet && decision) batchDrivers.push("seed");
    if (dcaToday) batchDrivers.push("dca");
    if (
      decision &&
      cfg.engines.regime &&
      prevRegime !== null &&
      (decision.rp.regime !== prevRegime || decision.rp.gateActive !== prevGate)
    )
      batchDrivers.push("regime");
    if (
      cfg.engines.volTarget &&
      volMult !== undefined &&
      volMultAtRebalance !== undefined &&
      Math.abs(volMult - volMultAtRebalance) * 100 > cfg.volTriggerPp
    )
      batchDrivers.push("volTarget");
    if (
      cfg.engines.valuation &&
      tilt !== undefined &&
      tiltAtRebalance !== undefined &&
      Math.abs(tilt - tiltAtRebalance) * 100 > cfg.valueTriggerPp
    )
      batchDrivers.push("valuation");
    if (
      cfg.engines.sentiment &&
      sentTilt !== undefined &&
      sentTiltAtRebalance !== undefined &&
      Math.abs(sentTilt - sentTiltAtRebalance) * 100 > cfg.sentTriggerPp
    )
      batchDrivers.push("sentiment");
    if (
      decision &&
      cfg.engines.drift &&
      equity > 0 &&
      cfg.tickers.some((t) => {
        const px = priceOf(t, date);
        const tgt = perTickerTarget * (inEarningsWindow(t, date) ? cfg.earnings.scale : 1);
        return px ? Math.abs(((units.get(t) ?? 0) * px) / equity - tgt) * 100 > cfg.driftThresholdPp : false;
      })
    )
      batchDrivers.push("drift");

    if (decision && batchDrivers.length && equity > 0) {
      const targetStockValue = equity * equityTarget;
      const plan = cfg.tickers
        .map((t) => {
          const px = priceOf(t, date);
          const scale = inEarningsWindow(t, date) ? cfg.earnings.scale : 1;
          const delta = px ? (targetStockValue * scale) / cfg.tickers.length / px - (units.get(t) ?? 0) : 0;
          return { t, px: px as number | undefined, delta, notional: px ? Math.abs(delta) * px : 0 };
        })
        .filter((p) => p.px && p.notional >= cfg.minTradeUsdt);

      const driversFor = (t: string): TradeDriver[] => [
        ...batchDrivers,
        ...(inEarningsWindow(t, date) && !batchDrivers.includes("earnings") ? (["earnings"] as TradeDriver[]) : []),
      ];

      const fill = (p: (typeof plan)[number], buying: boolean) => {
        const px = p.px as number;
        if (buying) {
          const probe = Math.min(p.notional, cash);
          const rate = costRateOf(p.t, date, probe, inEarningsWindow(p.t, date));
          const notional = Math.min(probe, cash / (1 + rate));
          if (notional * (1 + rate) < cfg.minTradeUsdt) return;
          const cost = notional * rate;
          cash -= notional * (1 + rate);
          units.set(p.t, (units.get(p.t) ?? 0) + notional / px);
          totalCosts += cost;
          const pf = positionFlows.get(p.t);
          if (pf) {
            pf.bought += notional + cost;
            pf.fills += 1;
          }
          trades.push({ date, ticker: p.t, unitsDelta: notional / px, notionalUsdt: notional, costUsd: cost, drivers: driversFor(p.t) });
        } else {
          const rate = costRateOf(p.t, date, p.notional, inEarningsWindow(p.t, date));
          const cost = p.notional * rate;
          cash += p.notional * (1 - rate);
          units.set(p.t, (units.get(p.t) ?? 0) + p.delta);
          totalCosts += cost;
          const pf = positionFlows.get(p.t);
          if (pf) {
            pf.sold += p.notional - cost;
            pf.fills += 1;
          }
          trades.push({ date, ticker: p.t, unitsDelta: p.delta, notionalUsdt: p.notional, costUsd: cost, drivers: driversFor(p.t) });
        }
      };

      // 先卖后买：卖出释放的现金可立即用于买入，避免同日无谓的负余额
      for (const p of plan.filter((x) => x.delta < 0)) fill(p, false);
      for (const p of plan.filter((x) => x.delta > 0)) fill(p, true);
      if (plan.length) {
        anyTradeYet = true;
        volMultAtRebalance = volMult ?? volMultAtRebalance;
        tiltAtRebalance = tilt ?? tiltAtRebalance;
        sentTiltAtRebalance = sentTilt ?? sentTiltAtRebalance;
      }
    }

    if (decision) {
      prevRegime = decision.rp.regime;
      prevGate = decision.rp.gateActive;
    }
    regimeDays[regimePoint.regime] = (regimeDays[regimePoint.regime] ?? 0) + 1;
    strategyEquity.push({ date, value: equityOf(date, units, cash) });
    benchmarkEquity.push({ date, value: equityOf(date, benchUnits, benchCash) });
    benchmark6040Equity.push({ date, value: equityOf(date, b40Units, b40Cash) });
    for (const eb of extras) eb.equity.push({ date, value: extraEquityOf(eb, date) });
  }

  const lastDate = calendar[calendar.length - 1] ?? "";
  const finalEquity = strategyEquity[strategyEquity.length - 1]?.value ?? 0;
  const finalWeights: Record<string, number> = {};
  const positions: PositionStat[] = [];
  for (const t of cfg.tickers) {
    const px = priceOf(t, lastDate) ?? 0;
    const u = units.get(t) ?? 0;
    const value = u * px;
    finalWeights[t] = finalEquity > 0 ? value / finalEquity : 0;
    const pf = positionFlows.get(t) ?? { bought: 0, sold: 0, fills: 0 };
    const pnl = value + pf.sold - pf.bought;
    positions.push({
      ticker: t,
      units: u,
      price: px,
      value,
      weight: finalWeights[t] as number,
      bought: pf.bought,
      sold: pf.sold,
      pnl,
      returnPct: pf.bought > 0 ? pnl / pf.bought : null,
      fills: pf.fills,
    });
  }
  positions.sort((a, b) => b.value - a.value || a.ticker.localeCompare(b.ticker));
  finalWeights["cash"] = finalEquity > 0 ? cash / finalEquity : 0;

  return {
    calendar,
    strategyEquity,
    benchmarkEquity,
    benchmark6040Equity,
    extraBenchmarks: Object.fromEntries(
      extras.map((eb) => [eb.key, { key: eb.key, label: eb.label, tickers: eb.tickers, equity: eb.equity, flows: eb.flows }]),
    ),
    flows,
    trades,
    regimeDays,
    finalWeights,
    positions,
    costsPaid: totalCosts,
    targetSeries,
  };
}
