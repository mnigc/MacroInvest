import { fetchMacroBundle, MAX_SERIES_LAG_DAYS } from "../data/fred.js";
import { computeRegimeTimeline, WARMUP_DAYS, type RegimeConfig, type RegimePoint } from "../strategy/regime.js";
import {
  composeEquityTarget,
  latestVolMultiplier,
  latestValuationTilt,
  latestSentimentTilt,
  type SentimentConfig,
  type ValuationConfig,
  type VolTargetConfig,
} from "../strategy/overlays.js";
import type { TradeDriver } from "../strategy/drivers.js";
import { isWeeklyDcaDay } from "../data/schedule.js";
import {
  initSchema,
  latestPrices,
  latestPriceSnapshot,
  loadPortfolio,
  loadRuntimeState,
  recordTrades,
  savePortfolio,
  saveRuntimeState,
  saveExecutorPreview,
  allEarningsByTicker,
  latestAdv,
  upsertEarningsDates,
  getPool,
  usClosesByTicker,
  withTransaction,
} from "../db/index.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { parseFredCsv } from "../data/stats.js";
import type { Point } from "../data/stats.js";
import { loadCape, loadSentiment } from "../backtest/context.js";

/**
 * 执行器：七个模块（定投/体制/波动率目标/估值锚/情绪/漂移/财报）→ 一张目标权重表 → 与当前组合求差额 → 交易。
 *
 * 时间口径（与回测同构、无前视）：
 *   信号日 T = 成交日 D 的前一个交易日收盘（体制/波动率/估值/情绪都用 T 及之前的数据）；
 *   成交日 D = 所有标的最新共同收盘价日期（tradeDate），按 D 收盘价纸面成交。
 *   因此运行日（UTC）不再冒充交易日：cron 在 T+1 凌晨运行，用 D 收盘价成交 T 日信号。
 *
 * 目标仓位四层合成与回测同口径：体制档位（含 Sahm 门）× 波动率乘数 × (1+估值偏移) × (1+情绪偏移)，
 * 个股层再叠加财报缩放。纸面成交价 = 最近同步收盘价，成本逐笔计提（半价差+√冲击，按 ADV20；
 * 无成交量数据退回 slippagePercent），现金按 DGS3MO 日频计息。
 *
 * 触发条件与回测一致：seed / dca / regime / volTarget / valuation / sentiment / retarget / drift / earnings。
 * 估值/情绪/波动率的独立触发状态（上次调仓时点读数）存在 runtime_state，跨轮保持。
 *
 * dryRun = true 时全流程照算但不落任何库（也不跑 DDL）——这是"下一轮会做什么"的预演入口。
 * 非 dry-run 时所有写库操作在同一事务内完成，并以 executor_runs(mode, trade_date) 做幂等保护。
 */

export interface ExecutorConfig {
  tickers: string[];
  /** 账本分区标签（paper），与回测的 backtest 分区区分 */
  mode: string;
  startCash: number;
  /** 每周五收盘定投额（唯一的外部现金注入来源） */
  dcaUsdt: number;
  driftThresholdPp: number;
  minTradeUsdt: number;
  /** 无成交量数据时的退回单边成本（百分比） */
  slippagePercent: number;
  regime: RegimeConfig;
  earnings: { enabled: boolean; riskOffDaysBefore: number; scaleFactor: number; restoreDaysAfter: number };
  volTarget: VolTargetConfig & { enabled: boolean };
  valuation: ValuationConfig & { enabled: boolean };
  sentiment: SentimentConfig & { enabled: boolean };
  cost: { halfSpreadBps: number; impactCoef: number; earningsMult: number };
  cashInterest: boolean;
  /** 波动率/估值/情绪触发阈值（百分点）——与回测 engine 的 *TriggerPp 同源 */
  volTriggerPp: number;
  valueTriggerPp: number;
  sentTriggerPp: number;
  /** 只算不写：跳过全部持久化，返回值里带完整预告 */
  dryRun?: boolean;
  /** 策略配置签名：与 runtime_state.sig 不一致 → 本轮立即对齐新目标表（retarget） */
  configSig?: string;
  /** 同账本同交易日已有执行记录时仍强制再跑一轮（默认拒绝，防重试重复成交） */
  force?: boolean;
}

export interface ExecutionSummary {
  /** 成交日 = 所有标的最新共同收盘日（也是数据日） */
  asOf: string;
  /** 信号日（前一个交易日收盘） */
  signalDate: string;
  regime: RegimePoint;
  prices: Map<string, number>;
  portfolioBefore: { cash: number; positions: Map<string, number> };
  equityBefore: number;
  targetWeights: Record<string, number>;
  /** 四层合成的目标股票仓位（体制 × 波动率 × 估值 × 情绪） */
  composedEquityTarget: number;
  composition: { regimeTarget: number; volMult: number | undefined; tilt: number | undefined; sentTilt: number | undefined };
  /** 本轮计提的现金利息（美元；未启用或无利率数据为 0） */
  cashInterestUsd: number;
  /** 本轮注入的现金（美元）：周五定投额；未注入为 0 */
  injectionUsd: number;
  trades: {
    date: string;
    ticker: string;
    unitsDelta: number;
    notionalUsdt: number;
    costUsd: number;
    drivers: TradeDriver[];
  }[];
  equityAfter: number;
  earningsAffected: string[];
  /** 下一轮预告（正常与 dry-run 都返回；只有非 dry-run 落库） */
  preview: Record<string, unknown>;
}

const utcToday = (): string => new Date().toISOString().slice(0, 10);
/** 价格新鲜度守卫：最新交易日距今最多容忍的自然日（覆盖周末/小长假） */
export const MAX_PRICE_LAG_DAYS = 5;

/**
 * 财报日 CSV（data/earnings/{TICKER}.csv，date,value 格式）导入 DB。
 * 每次运行都做幂等 upsert（每季仅约 12 条/标的）：若只在空表时导入，
 * Actions 后续同步来的新财报日就永远进不了执行器。
 */
async function importEarningsCsvs(): Promise<number> {
  const dir = "data/earnings";
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".csv")) continue;
    const ticker = f.replace(".csv", "").toUpperCase();
    const points = parseFredCsv(readFileSync(`${dir}/${f}`, "utf8"));
    if (!points.length) continue;
    await upsertEarningsDates(points.map((p: Point) => ({ ticker, date: p.date })));
    total += points.length;
  }
  return total;
}

export async function runOnce(cfg: ExecutorConfig): Promise<ExecutionSummary> {
  // dry-run 不落任何库：连 DDL 也不跑（只读依赖已有表结构）
  if (!cfg.dryRun) {
    await initSchema();
    const importedEarnings = await importEarningsCsvs();
    if (importedEarnings) console.log(`财报日历已从 CSV 导入 ${importedEarnings} 条`);
  }

  // 1) 价格快照：严格取所有标的的共同最新交易日（不拿 UTC 日历日冒充交易日）
  const { date: tradeDate, prices } = await latestPriceSnapshot(cfg.tickers);
  const todayUtc = utcToday();
  const priceLag = Math.round((Date.parse(todayUtc) - Date.parse(tradeDate)) / 86_400_000);
  if (priceLag < 0 || priceLag > MAX_PRICE_LAG_DAYS) {
    throw new Error(
      `最新股价日期 ${tradeDate} 距今天 ${todayUtc} 为 ${priceLag} 天（允许 0~${MAX_PRICE_LAG_DAYS}）——价格未同步或严重滞后，拒绝交易`,
    );
  }

  // 2) 体制引擎：FRED → 时间线 → 信号日（严格早于成交日的最后一天）→ 最新状态（含 Sahm 门）
  const bundle = await fetchMacroBundle();
  const timeline = computeRegimeTimeline(bundle, cfg.regime);
  const latestPoint = timeline[timeline.length - 1];
  if (!latestPoint) throw new Error("体制时间线为空：宏观序列数据不足（每路需 ≥3 年历史）");
  const calendarLag = Math.round(
    (Date.parse(bundle.trend.at(-1)?.date ?? latestPoint.date) - Date.parse(latestPoint.date)) / 86_400_000,
  );
  if (calendarLag > MAX_SERIES_LAG_DAYS) {
    throw new Error(
      `体制时间线最新点停在 ${latestPoint.date}，落后 SP500 日历 ${calendarLag} 天——序列重叠不足以填满 ${WARMUP_DAYS} 天预热窗口`,
    );
  }
  const signalPoint = [...timeline].reverse().find((p) => p.date < tradeDate);
  if (!signalPoint) {
    throw new Error(`找不到早于成交日 ${tradeDate} 的体制信号点——没有 T 日信号就无法按 T+1 成交`);
  }
  const regimePoint: RegimePoint = signalPoint;
  const signalDate = signalPoint.date;

  const prevState = await loadRuntimeState(cfg.mode);
  const regimeChanged = prevState !== null && prevState.equityTarget !== regimePoint.equityTarget;
  const retarget = prevState !== null && cfg.configSig !== undefined && (prevState.sig ?? null) !== cfg.configSig;

  // 3) 叠加层（全部只用信号日及之前的数据）
  let volMult: number | undefined;
  if (cfg.volTarget.enabled) {
    const since = new Date(Date.parse(tradeDate) - (cfg.volTarget.lookbackDays + 60) * 86_400_000).toISOString().slice(0, 10);
    const closesMap = await usClosesByTicker(cfg.tickers, since);
    // 按日期取交集再对齐：旧实现按数组长度尾部对齐，任一标的缺一天/停牌就会跨标的错位算收益
    const lists = cfg.tickers.map((t) => closesMap.get(t));
    if (lists.every((m): m is Map<string, number> => !!m)) {
      const common = [...(lists[0] as Map<string, number>).keys()]
        .filter((d) => d <= signalDate && lists.every((m) => (m as Map<string, number>).has(d)))
        .sort();
      if (common.length >= cfg.volTarget.lookbackDays + 1) {
        const dates = common.slice(-(cfg.volTarget.lookbackDays + 1));
        const arrays = new Map<string, number[]>(
          cfg.tickers.map((t, k) => [t, dates.map((d) => (lists[k] as Map<string, number>).get(d) as number)]),
        );
        volMult = latestVolMultiplier(arrays, cfg.volTarget);
      }
    }
  }
  const tilt = cfg.valuation.enabled ? latestValuationTilt(loadCape(), cfg.valuation, signalDate) : undefined;
  const sentTilt = cfg.sentiment.enabled ? latestSentimentTilt(loadSentiment(), cfg.sentiment, signalDate) : undefined;
  const composedEquityTarget = composeEquityTarget(regimePoint.equityTarget, volMult, tilt, sentTilt);

  // 4) 组合状态：换篮子时旧持仓（不在当前 tickers 内）也要能定价并清仓，不能静默 NaN
  const { positions, cash } = await loadPortfolio(cfg.mode);
  const positionsBefore = new Map(positions);
  const heldExtras = [...positions.keys()].filter((t) => !cfg.tickers.includes(t));
  const extraPrices = heldExtras.length ? await latestPrices(heldExtras) : new Map<string, number>();
  for (const t of heldExtras) {
    if (extraPrices.get(t) === undefined) {
      throw new Error(`旧持仓 ${t} 缺少最新价格，无法按目标清仓迁移——先同步价格或手动清理该持仓`);
    }
  }
  const priceOf = (t: string): number => {
    const px = prices.get(t) ?? extraPrices.get(t);
    if (px === undefined) throw new Error(`缺少 ${t} 的最新价格`);
    return px;
  };
  const equityOf = (p: Map<string, number>, c: number): number => {
    let v = c;
    for (const [t, u] of p) v += u * priceOf(t);
    return v;
  };

  let workingCash = cash;
  let seeded = false;
  if (positions.size === 0 && cash === 0) {
    workingCash = cfg.startCash; // 首次运行：注入初始资金
    seeded = true;
  }

  // 4.5) 现金计息：以上一轮成交日到本轮成交日的交易日历天数计（上限 10 天防长停后一次性补太多）
  let cashInterestUsd = 0;
  if (cfg.cashInterest && prevState && workingCash > 0) {
    const rateSeries = bundle.cash ?? [];
    const rate = [...rateSeries].reverse().find((p) => p.date <= tradeDate)?.value;
    const days = Math.min(10, Math.max(0, Math.round((Date.parse(tradeDate) - Date.parse(prevState.asOf)) / 86_400_000)));
    if (rate !== undefined && days > 0) {
      cashInterestUsd = (workingCash * rate) / 100 / 365 * days;
      workingCash += cashInterestUsd;
    }
  }

  // 5) 注入引擎：每周五收盘定投（按成交日是周五判断，周五休市则前补到本周最后交易日）。
  //    以"当日已有 dca 成交"去重：若注入后写库前崩溃，重跑不会二次注资。
  let dcaApplied = false;
  let injectionUsd = 0;
  const dcaTradedOn = async (date: string): Promise<boolean> => {
    const { rows } = await getPool().query<{ n: string }>(
      "select count(*)::text as n from trades where mode = $1 and reason like '%dca%' and date = $2",
      [cfg.mode, date],
    );
    return (rows[0]?.n ?? "0") !== "0";
  };
  if (cfg.dcaUsdt > 0 && isWeeklyDcaDay(tradeDate, timeline.find((p) => p.date > tradeDate)?.date) && !(await dcaTradedOn(tradeDate))) {
    workingCash += cfg.dcaUsdt;
    injectionUsd = cfg.dcaUsdt;
    dcaApplied = true;
  }

  // 6) 财报引擎：临近财报（前 N 天~后 M 天）的个股目标权重乘以缩放系数，余额留在现金筒。
  //    日历窗口以成交日计算（与回测 engine 的日期口径一致）。
  const earningsAffected: string[] = [];
  const scaleOf = new Map<string, number>(cfg.tickers.map((t) => [t, 1]));
  const earnDates = await allEarningsByTicker(cfg.tickers);
  if (cfg.earnings.enabled) {
    const afterDays = cfg.earnings.restoreDaysAfter;
    for (const t of cfg.tickers) {
      for (const d of earnDates.get(t) ?? []) {
        const diffDays = Math.round((Date.parse(d) - Date.parse(tradeDate)) / 86_400_000);
        if (diffDays <= cfg.earnings.riskOffDaysBefore && diffDays >= -afterDays) {
          scaleOf.set(t, cfg.earnings.scaleFactor);
          earningsAffected.push(t);
          break;
        }
      }
    }
  }

  // 7) 目标权重表：四层合成的股票仓位等权分到个股，财报引擎逐股缩放，余量归现金
  const equityBefore = equityOf(positions, workingCash);
  const perTicker = composedEquityTarget / cfg.tickers.length;
  const targetWeights: Record<string, number> = {};
  for (const t of cfg.tickers) targetWeights[t] = equityBefore > 0 ? perTicker * (scaleOf.get(t) ?? 1) : 0;

  // 逐笔成本：ADV20 可得则半价差+冲击，否则退回 slippagePercent
  const adv = await latestAdv(cfg.tickers);
  const costRateOf = (t: string, notional: number, inEarningsWindow: boolean): number => {
    const a = adv.get(t);
    let bps = a !== undefined && a > 0 ? cfg.cost.halfSpreadBps + cfg.cost.impactCoef * Math.sqrt(notional / a) * 10_000 : cfg.slippagePercent * 100;
    if (inEarningsWindow) bps *= cfg.cost.earningsMult;
    return bps / 10000;
  };

  // 8) 触发判断：与回测 engine 的 batchDrivers 逐项对齐
  const driftOf = (t: string): number => {
    const px = priceOf(t);
    const w = px > 0 && equityBefore > 0 ? ((positions.get(t) ?? 0) * px) / equityBefore : 0;
    return (w - (targetWeights[t] ?? 0)) * 100;
  };
  const drifted = new Set(cfg.tickers.filter((t) => Math.abs(driftOf(t)) > cfg.driftThresholdPp));
  // 首轮建仓的空仓会让每只标的"偏离"满额目标权重，那是建仓的必然结果而非漂移引擎的独立判断
  if (seeded) drifted.clear();

  const volTrig =
    !!cfg.volTarget.enabled && volMult !== undefined && prevState?.volMult != null && Math.abs(volMult - prevState.volMult) * 100 > cfg.volTriggerPp;
  const valTrig =
    !!cfg.valuation.enabled && tilt !== undefined && prevState?.tilt != null && Math.abs(tilt - prevState.tilt) * 100 > cfg.valueTriggerPp;
  const sentTrig =
    !!cfg.sentiment.enabled && sentTilt !== undefined && prevState?.sentTilt != null && Math.abs(sentTilt - prevState.sentTilt) * 100 > cfg.sentTriggerPp;

  const batchDrivers: TradeDriver[] = [];
  if (seeded) batchDrivers.push("seed");
  if (dcaApplied) batchDrivers.push("dca");
  if (regimeChanged) batchDrivers.push("regime");
  if (volTrig) batchDrivers.push("volTarget");
  if (valTrig) batchDrivers.push("valuation");
  if (sentTrig) batchDrivers.push("sentiment");
  if (retarget && !seeded) batchDrivers.push("retarget");
  if (drifted.size) batchDrivers.push("drift");

  const trades: ExecutionSummary["trades"] = [];
  if (batchDrivers.length && equityBefore > 0) {
    const plan = cfg.tickers.map((t) => {
      const px = priceOf(t);
      const targetUnits = (equityBefore * (targetWeights[t] ?? 0)) / px;
      const delta = targetUnits - (positions.get(t) ?? 0);
      return { t, px, delta, notional: Math.abs(delta) * px, exit: false };
    });
    // 换篮子：旧持仓不在当前 tickers 内 → 目标 0，一并卖出清仓
    for (const t of heldExtras) {
      const u = positions.get(t) ?? 0;
      if (u <= 0) continue;
      const px = priceOf(t);
      plan.push({ t, px, delta: -u, notional: u * px, exit: true });
    }
    const driversFor = (t: string, exit: boolean): TradeDriver[] => {
      if (exit) return batchDrivers.length ? [...batchDrivers] : ["retarget"];
      return [...batchDrivers, ...(scaleOf.get(t) !== 1 && !batchDrivers.includes("earnings") ? (["earnings"] as TradeDriver[]) : [])];
    };

    // 先卖后买：卖出释放的现金可立即用于买入；买入受可用现金硬约束（含成本），杜绝负现金
    const execute = (p: { t: string; px: number; delta: number; notional: number; exit: boolean }, buying: boolean) => {
      if (buying) {
        const rate = costRateOf(p.t, Math.min(p.notional, workingCash), scaleOf.get(p.t) !== 1);
        const notional = Math.min(p.notional, workingCash / (1 + rate));
        if (notional * (1 + rate) < cfg.minTradeUsdt) return;
        const cost = notional * rate;
        const delta = notional / p.px;
        workingCash -= notional * (1 + rate);
        positions.set(p.t, (positions.get(p.t) ?? 0) + delta);
        trades.push({ date: tradeDate, ticker: p.t, unitsDelta: delta, notionalUsdt: notional, costUsd: cost, drivers: driversFor(p.t, false) });
        return;
      }
      if (p.notional < cfg.minTradeUsdt && !p.exit) return;
      const rate = costRateOf(p.t, p.notional, !p.exit && scaleOf.get(p.t) !== 1);
      const cost = p.notional * rate;
      workingCash += p.notional * (1 - rate);
      const nextUnits = (positions.get(p.t) ?? 0) + p.delta;
      positions.set(p.t, nextUnits);
      trades.push({ date: tradeDate, ticker: p.t, unitsDelta: p.delta, notionalUsdt: p.notional, costUsd: cost, drivers: driversFor(p.t, p.exit) });
    };

    for (const p of plan.filter((x) => x.delta < 0)) execute(p, false);
    for (const p of plan.filter((x) => x.delta > 0)) execute(p, true);
    // 清掉已清仓/残值极小的标的，避免 portfolio_state 残留 0 仓行
    for (const [t, u] of [...positions]) if (Math.abs(u) < 1e-9) positions.delete(t);
  }

  const preview = buildPreview();

  // 9) 持久化：单事务 + 幂等保护（dry-run 全跳过）
  const rebalanced = trades.length > 0;
  const nextRuntime: Parameters<typeof saveRuntimeState>[1] = {
    regime: regimePoint.regime,
    equityTarget: regimePoint.equityTarget,
    score: regimePoint.score,
    asOf: tradeDate,
    sig: cfg.configSig,
    // 独立触发的比较基准只在真正调仓后更新（与回测 *AtRebalance 更新时机一致）
    volMult: rebalanced ? (volMult ?? prevState?.volMult ?? null) : (prevState?.volMult ?? null),
    tilt: rebalanced ? (tilt ?? prevState?.tilt ?? null) : (prevState?.tilt ?? null),
    sentTilt: rebalanced ? (sentTilt ?? prevState?.sentTilt ?? null) : (prevState?.sentTilt ?? null),
  };
  if (!cfg.dryRun) {
    await withTransaction(async (client) => {
      if (cfg.force) {
        await client.query(
          "insert into executor_runs (mode, as_of) values ($1, $2) on conflict (mode, as_of) do update set completed_at = now()",
          [cfg.mode, tradeDate],
        );
      } else {
        const ins = await client.query(
          "insert into executor_runs (mode, as_of) values ($1, $2) on conflict (mode, as_of) do nothing",
          [cfg.mode, tradeDate],
        );
        if (!ins.rowCount) {
          throw new Error(`账本 "${cfg.mode}" 在 ${tradeDate} 已执行过一轮（幂等保护）；确需重跑请追加 --force`);
        }
      }
      await savePortfolio(cfg.mode, positions, workingCash, client);
      if (trades.length) await recordTrades(cfg.mode, trades, client);
      await saveRuntimeState(cfg.mode, nextRuntime, client);
      await saveExecutorPreview(cfg.mode, preview, client);
    });
  }

  return {
    asOf: tradeDate,
    signalDate,
    regime: regimePoint,
    prices,
    portfolioBefore: { cash, positions: positionsBefore },
    equityBefore: equityBefore > 0 ? equityBefore : 0,
    targetWeights,
    composedEquityTarget,
    composition: { regimeTarget: regimePoint.equityTarget, volMult, tilt, sentTilt },
    cashInterestUsd,
    injectionUsd,
    trades,
    equityAfter: equityBefore > 0 ? equityOf(positions, workingCash) : 0,
    earningsAffected: [...new Set(earningsAffected)],
    preview,
  };

  /** 下一轮预告：确定性规则可提前算出"下一轮会做什么"（dry-run 也返回） */
  function buildPreview(): Record<string, unknown> {
    const nextFriday = (() => {
      // 以"今天"为基准（而非数据日）：避免周末/假期回看时把已过去的周五当"下一轮"
      const d = new Date(Date.parse(todayUtc + "T00:00:00Z"));
      d.setUTCDate(d.getUTCDate() + ((5 - d.getUTCDay() + 7) % 7 || 7));
      return d.toISOString().slice(0, 10);
    })();
    const eq = equityOf(positions, workingCash);
    // 下周五定投按当期目标权重分摊（财报窗口内的标的按缩放后权重）
    const weights = cfg.tickers.map((t) => perTicker * (scaleOf.get(t) ?? 1));
    const wSum = weights.reduce((a, b) => a + b, 0) || 1;
    const plannedDca = cfg.tickers.map((t, i) => ({
      ticker: t,
      usdt: Math.round(((cfg.dcaUsdt * (weights[i] as number)) / wSum) * 100) / 100,
    }));
    const drifts = cfg.tickers.map((t) => ({
      ticker: t,
      driftPp: Math.round(driftOfSafe(t) * 100) / 100,
      thresholdPp: cfg.driftThresholdPp,
    }));
    const earningsNext14d: { ticker: string; date: string }[] = [];
    for (const t of cfg.tickers) {
      for (const d of earnDates.get(t) ?? []) {
        const diff = Math.round((Date.parse(d) - Date.parse(tradeDate)) / 86_400_000);
        if (diff >= 0 && diff <= 14) earningsNext14d.push({ ticker: t, date: d });
      }
    }
    return {
      asOf: tradeDate,
      signalDate,
      regime: regimePoint.regime,
      score: Math.round(regimePoint.score * 1000) / 1000,
      sahm: regimePoint.sahm,
      gateActive: regimePoint.gateActive,
      composition: {
        regimeTarget: regimePoint.equityTarget,
        volMult: volMult ?? null,
        tilt: tilt ?? null,
        sentTilt: sentTilt ?? null,
        final: Math.round(composedEquityTarget * 10000) / 10000,
      },
      equity: Math.round(eq * 100) / 100,
      drifts,
      nextFriday: cfg.dcaUsdt > 0 ? { date: nextFriday, injectionUsdt: cfg.dcaUsdt, planned: plannedDca } : null,
      earningsNext14d,
    };
  }

  // 预告里的漂移：组合未变时与上面 driftOf 相同；组合已按本轮成交更新后，预告反映"若现在就是下一轮"
  function driftOfSafe(t: string): number {
    const px = priceOf(t);
    const eq = equityOf(positions, workingCash);
    const w = px > 0 && eq > 0 ? ((positions.get(t) ?? 0) * px) / eq : 0;
    const tgt = perTicker * (scaleOf.get(t) ?? 1);
    return (w - tgt) * 100;
  }
}
