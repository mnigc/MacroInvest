import "dotenv/config";
import { existsSync, readFileSync } from "node:fs";
import { fetchMacroBundle, MACRO_SERIES } from "../data/fred.js";
import { computeRegimeTimeline, type MacroBundle, type RegimeConfig, type RegimePoint } from "../strategy/regime.js";
import { volMultiplierSeries, valuationTiltSeries, sentimentTiltSeries, type SentimentConfig, type ValuationConfig, type VolTargetConfig } from "../strategy/overlays.js";
import { computeAdvDollars, getPool, initSchema, loadPricesAndVolumesFromDb, upsertPrices } from "../db/index.js";
import { allEarningsByTicker } from "../db/index.js";
import { parseFredCsv, parsePriceCsv, type Point } from "../data/stats.js";

/**
 * 回测上下文装配：FRED 宏观 → 体制时间线；DB 价格/成交量 → ADV；财报全量；CAPE。
 * backtest / sweep / dry-run 预告共用这一份装配逻辑，保证所有消费方的口径一字不差。
 *
 * 装配即验证：宏观序列断供在这里就硬失败（fetchMacroBundle 内置守卫），
 * 价格缺失在这里就报错——不让任何下游拿到"看起来能跑"的残缺数据。
 */

export interface StrategyFile {
  /** tickers = 同一个组合的全部标的；etf = 其中没有财报日历的指数基金（财报覆盖校验时跳过） */
  basket: { tickers: string[]; etf?: string[] };
  /** 额外对照基准（第 4 条腿）：只用于回测对照，不参与策略选股/纸面账本 */
  benchmarks?: {
    etf?: { enabled?: boolean; label?: string; tickers: string[] };
  };
  engines: {
    dca: { enabled?: boolean; amountUsdt: number };
    regime: {
      scoreHigh: number;
      scoreLow: number;
      scoreRelease?: number;
      allocation: Record<string, number>;
      gate?: { sahmThreshold: number };
      signals: Record<string, { weight: number }>;
    };
    volTarget?: { enabled?: boolean; targetVol: number; lookbackDays: number; floor: number; ceiling: number; triggerPp: number };
    valuation?: { enabled?: boolean; maxTilt: number; lookbackYears: number; triggerPp: number };
    sentiment?: { enabled?: boolean; maxTilt: number; lookbackDays: number; minObs: number; triggerPp: number };
    drift: { thresholdPp: number };
    earnings: { enabled?: boolean; riskOffDaysBefore: number; scaleFactor: number; restoreDaysAfter: number };
  };
  execution: {
    mode?: string;
    minTradeUsdt: number;
    slippagePercent: number;
    cashInterest?: boolean;
    startCashUsdt?: number;
    cost?: { halfSpreadBps: number; impactCoef: number; earningsMult: number };
  };
  /** 投资窗口起点（默认 2020-01-01）：体制时间线先按全量宏观历史预热，再从这里切片 */
  backtest?: { startDate?: string };
}

/** 投资窗口起点（所有回测共用，含 2020-01-02 首个交易日） */
export const DEFAULT_START_DATE = "2020-01-01";

export function loadStrategyFile(path = "config/strategy.json"): StrategyFile {
  return JSON.parse(readFileSync(path, "utf8")) as StrategyFile;
}

export function regimeConfigOf(s: StrategyFile): RegimeConfig {
  const sig = s.engines.regime.signals;
  const w = {
    liquidity: sig.liquidity?.weight ?? 0.24,
    volatility: sig.volatility?.weight ?? 0.24,
    rates: sig.rates?.weight ?? 0.16,
    trend: sig.trend?.weight ?? 0.16,
    credit: sig.credit?.weight ?? 0.2,
  };
  return {
    weights: w,
    scoreHigh: s.engines.regime.scoreHigh,
    scoreLow: s.engines.regime.scoreLow,
    scoreRelease: s.engines.regime.scoreRelease ?? 0.45,
    allocation: {
      riskOn: s.engines.regime.allocation.riskOn ?? 1.0,
      neutral: s.engines.regime.allocation.neutral ?? 0.6,
      riskOff: s.engines.regime.allocation.riskOff ?? 0.25,
    },
    gate: s.engines.regime.gate ? { sahmThreshold: s.engines.regime.gate.sahmThreshold } : undefined,
  };
}

export function volTargetConfigOf(s: StrategyFile): VolTargetConfig & { enabled: boolean; triggerPp: number } {
  const v = s.engines.volTarget;
  return {
    enabled: v?.enabled ?? false,
    targetVol: v?.targetVol ?? 0.15,
    lookbackDays: v?.lookbackDays ?? 21,
    floor: v?.floor ?? 0.5,
    ceiling: v?.ceiling ?? 1.0,
    triggerPp: v?.triggerPp ?? 10,
  };
}

export function valuationConfigOf(s: StrategyFile): ValuationConfig & { enabled: boolean; triggerPp: number } {
  const v = s.engines.valuation;
  return {
    enabled: v?.enabled ?? false,
    maxTilt: v?.maxTilt ?? 0.15,
    lookbackYears: v?.lookbackYears ?? 20,
    triggerPp: v?.triggerPp ?? 5,
  };
}

export function sentimentConfigOf(s: StrategyFile): SentimentConfig & { enabled: boolean; triggerPp: number } {
  const v = s.engines.sentiment;
  return {
    enabled: v?.enabled ?? false,
    maxTilt: v?.maxTilt ?? 0.1,
    lookbackDays: v?.lookbackDays ?? 120,
    minObs: v?.minObs ?? 40,
    triggerPp: v?.triggerPp ?? 5,
  };
}

export interface BacktestContext {
  bundle: MacroBundle;
  timeline: RegimePoint[];
  /** 收盘价（可能与时间线日历不同长度） */
  closes: Map<string, Point[]>;
  /** ADV20（美元），无成交量数据时为空表 */
  advDollars: Map<string, Point[]>;
  /** 全部历史财报日 */
  earningsByTicker: Map<string, string[]>;
  /** 第 4 条对照基准（ETF 等权买入持有）的标签、标的与价格；未配置/缺价为空 */
  benchLabel: string;
  benchTickers: string[];
  benchCloses: Map<string, Point[]>;
  benchAdvDollars: Map<string, Point[]>;
  /** CAPE 月度序列；未同步时为空 */
  cape: Point[];
  /** 新闻情绪日读数（0~100）；未同步时为空 */
  sentiment: Point[];
  /** 与时间线日历对齐的叠加层序列 */
  volMult: (number | undefined)[];
  tilt: (number | undefined)[];
  sentTilt: (number | undefined)[];
  /** 数据可用性注记（页面/控制台展示用） */
  notes: string[];
  volCfg: VolTargetConfig & { enabled: boolean; triggerPp: number };
  valCfg: ValuationConfig & { enabled: boolean; triggerPp: number };
  sentCfg: SentimentConfig & { enabled: boolean; triggerPp: number };
}

/**
 * data/valuation/cape.csv（date,value 月度）——sync-valuation.py 的产物；缺失返回空。
 * 防前视：multpl 的月度 CAPE 戳记在月初，但该月读数要到月末才可得；
 * 这里统一把可用日期右移到次月 1 日（date 是"可知日"），回测与纸面执行器同一口径。
 */
export function nextMonthFirst(date: string): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${String(ny).padStart(4, "0")}-${String(nm).padStart(2, "0")}-01`;
}

export function loadCape(): Point[] {
  const path = "data/valuation/cape.csv";
  if (!existsSync(path)) return [];
  const points = parseFredCsv(readFileSync(path, "utf8"));
  return points
    .map((p) => ({ date: nextMonthFirst(p.date), value: p.value }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** data/news/sentiment.csv（date,value 日读数）——sync-news.py 的产物；缺失返回空 */
export function loadSentiment(): Point[] {
  const path = "data/news/sentiment.csv";
  if (!existsSync(path)) return [];
  const points = parseFredCsv(readFileSync(path, "utf8"));
  return points.sort((a, b) => a.date.localeCompare(b.date));
}

export async function loadBacktestContext(
  s: StrategyFile,
  opts: { withPrices?: boolean; bundle?: MacroBundle; saveMacro?: boolean } = {},
): Promise<BacktestContext> {
  const { withPrices = true, bundle: providedBundle, saveMacro = true } = opts;
  await initSchema();
  const notes: string[] = [];

  const bundle = providedBundle ?? (await fetchMacroBundle());
  const fullTimeline = computeRegimeTimeline(bundle, regimeConfigOf(s));
  if (!fullTimeline.length) throw new Error("体制时间线为空：宏观序列历史不足（每路需 ≥3 年）");

  // 宏观序列缓存入库（供前端信号图表复用）；多资产批量装配时由调用方传同一份 bundle 并跳过重复写库
  const db = getPool();
  if (saveMacro) {
    for (const [key, id] of Object.entries(MACRO_SERIES)) {
      const points = bundle[key as keyof MacroBundle] as Point[] | undefined;
      if (!points?.length) continue;
      const values: unknown[] = [];
      const tuples = points.map((_, i) => `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3})`);
      points.forEach((p, i) => values.push(id, p.date, p.value));
      await db.query(
        `insert into macro_observations (series, date, value) values ${tuples.join(",")}
         on conflict (series, date) do update set value = excluded.value`,
        values,
      );
    }
  }

  let closes = new Map<string, Point[]>();
  let advDollars = new Map<string, Point[]>();
  let earningsByTicker = new Map<string, string[]>();
  let benchLabel = "ETF 等权";
  let benchTickers: string[] = [];
  let benchCloses = new Map<string, Point[]>();
  let benchAdvDollars = new Map<string, Point[]>();
  if (withPrices) {
    const loaded = await loadPricesAndVolumesFromDb(s.basket.tickers);
    closes = loaded.closes;
    if (!closes.size) {
      // CSV 兜底（Actions 同步的传输格式），导入 DB 后统一从 DB 读
      const { readdirSync } = await import("node:fs");
      const dir = "data/prices";
      if (existsSync(dir)) {
        for (const f of readdirSync(dir)) {
          if (!f.endsWith(".csv")) continue;
          const ticker = f.replace(".csv", "").toUpperCase();
          const points = parsePriceCsv(readFileSync(`${dir}/${f}`, "utf8"));
          if (points.length) {
            closes.set(ticker, points);
            await upsertPrices(ticker, points);
          }
        }
      }
    }
    const available = s.basket.tickers.filter((t) => (closes.get(t)?.length ?? 0) > 50);
    if (!available.length) throw new Error("无可用股价（DB 与 data/prices 均为空）——先运行同步");
    closes = new Map(available.map((t) => [t, closes.get(t) as Point[]]));
    advDollars = computeAdvDollars(closes, loaded.volumes);
    if (!advDollars.size) notes.push("无成交量数据：成本退回 flatBps，ADV 冲击模型未生效（跑一次 sync-prices.py 回填 volume）");

    earningsByTicker = await allEarningsByTicker(available);
    if (![...earningsByTicker.values()].some((d) => d.length))
      notes.push("财报日历为空：回测中财报引擎按关闭处理（sync-prices.py --earnings-only 可回填）");
    // 第 4 条对照基准（ETF 等权）：价格与策略篮子分开装载，绝不混进 closes ——
    // ctx.closes 的键就是策略标的池，混入会让 ETF 变成策略持仓。
    const benchCfg = s.benchmarks?.etf;
    if (benchCfg?.enabled !== false && benchCfg?.tickers?.length) {
      benchLabel = benchCfg.label ?? "ETF 等权";
      const outside = benchCfg.tickers.filter((t) => !available.includes(t));
      const extra = outside.length ? await loadPricesAndVolumesFromDb(outside) : { closes: new Map<string, Point[]>(), volumes: new Map<string, Point[]>() };
      const allCloses = new Map<string, Point[]>([...closes, ...extra.closes]);
      const allVolumes = new Map<string, Point[]>([...(loaded.volumes ?? []), ...(extra.volumes ?? [])]);
      benchTickers = benchCfg.tickers.filter((t) => (allCloses.get(t)?.length ?? 0) > 50);
      const missingBench = benchCfg.tickers.filter((t) => !benchTickers.includes(t));
      if (missingBench.length)
        notes.push(`ETF 对照基准缺少价格：${missingBench.join(", ")}（先运行 sync-prices.py 同步；该腿暂不含这些标的）`);
      benchCloses = new Map(benchTickers.map((t) => [t, allCloses.get(t) as Point[]]));
      benchAdvDollars = computeAdvDollars(benchCloses, allVolumes);
    }

    const firstTimelineDate = fullTimeline[0]?.date ?? "9999";
    // 指数基金没有财报日历：覆盖校验只看个股，避免 ETF 的 0 条把告警打出来
    const etfSet = new Set(s.basket.etf ?? []);
    const stockAvailable = available.filter((t) => !etfSet.has(t));
    const histCoverage = Math.min(
      ...(stockAvailable.length ? stockAvailable : available).map((t) => (earningsByTicker.get(t) ?? []).filter((d) => d < firstTimelineDate).length),
    );
    if (histCoverage < 8) notes.push(`历史财报日覆盖不足（最少的一只仅 ${histCoverage} 条）：财报引擎在早期年份基本不触发`);
  }

  const cape = loadCape();
  if (!cape.length) notes.push("未找到 data/valuation/cape.csv：估值锚引擎按关闭处理（scripts/sync-valuation.py 可生成）");

  const sentiment = loadSentiment();
  const sentCfg = sentimentConfigOf(s);
  if (!sentiment.length) notes.push("未找到 data/news/sentiment.csv：情绪引擎按关闭处理（scripts/sync-news.py 可生成，历史无法回填需逐日积累）");
  else if (sentiment.length < sentCfg.minObs) notes.push(`情绪读数仅 ${sentiment.length} 天（< minObs ${sentCfg.minObs}）：偏移尚未生效，继续逐日积累`);

  // 叠加层在"完整价格日历"上计算，再对齐到时间线日历——时间线从预热后才开始，
  // 直接在时间线上滚动会丢掉启动段的回看窗口
  const fullCalendar = bundle.trend.map((p) => p.date);
  const idxOf = new Map(fullCalendar.map((d, i) => [d, i]));
  const volCfg = volTargetConfigOf(s);
  const valCfg = valuationConfigOf(s);
  const volFull = volMultiplierSeries(closes, fullCalendar, volCfg);
  const tiltFull = valuationTiltSeries(cape, fullCalendar, valCfg);
  const sentFull = sentimentTiltSeries(sentiment, fullCalendar, sentCfg);

  // 投资窗口切片：宏观预热（≥822 交易日）仍在完整历史上完成，但对外暴露的时间线只保留 startDate 之后
  const startDate = s.backtest?.startDate ?? DEFAULT_START_DATE;
  const timeline = fullTimeline.filter((p) => p.date >= startDate);
  if (!timeline.length) throw new Error(`体制时间线在 ${startDate} 之后为空（宏观历史不足以覆盖该起点）`);
  const volMult = timeline.map((p) => volFull[idxOf.get(p.date) as number]);
  const tilt = timeline.map((p) => tiltFull[idxOf.get(p.date) as number]);
  const sentTilt = timeline.map((p) => sentFull[idxOf.get(p.date) as number]);

  return { bundle, timeline, closes, advDollars, earningsByTicker, benchLabel, benchTickers, benchCloses, benchAdvDollars, cape, sentiment, volMult, tilt, sentTilt, notes, volCfg, valCfg, sentCfg };
}
