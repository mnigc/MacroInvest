/**
 * 仪表盘与策略引擎页共用的状态计算。
 * 七引擎读数、体制边缘、财报窗口、持仓偏离都在这里现算、两个页面各取所需，
 * 避免"同源数据两处算"将来跑出两套口径。全部是实测读数，没有一项是估算。
 */
import { existsSync, readFileSync } from "node:fs";
import {
  getArtifact,
  getEarningsCoverage,
  getEarningsWindowTickers,
  getExecutorPreview,
  getLatestRun,
  getNextEarnings,
  getPortfolio,
  getRegimePoints,
  getTickerBoard,
  getTrades,
} from "./db";
import { parseDrivers } from "./drivers";
import { dict, type Lang } from "../i18n";

export type EdgeKey = keyof typeof dict.zh.edge;
export const edgeLabel = (lang: Lang, key: EdgeKey) => dict[lang].edge[key];

export const fmtUsd = (v: number) => `$${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
export const fmtPct = (v: number, d = 1) => `${(v * 100).toFixed(d)}%`;

/** 状态行里的数字加粗：string 是说明文字，{b} 是读数 */
export type Tok = string | { b: string; cls?: string };

export interface NewsItem {
  ts: string | null;
  source: string;
  text: string;
  signal: "long" | "short" | "neutral";
  score: number | null;
  link: string;
}

/** sync-news.py 落的 latest.json：最近一批高影响新闻（首页情绪流展示用） */
export interface NewsFeed {
  fetchedAt: string;
  value: number | null;
  long: number;
  short: number;
  rated: number;
  items: NewsItem[];
}

export async function getEngineState() {
  const cfg = JSON.parse(readFileSync("../config/strategy.json", "utf8")) as {
    engines: {
      dca: { amountUsdt: number };
      regime: { scoreHigh: number; scoreLow: number; scoreRelease: number; allocation: Record<string, number>; gate?: { sahmThreshold: number }; signals: Record<string, { weight: number }> };
      volTarget?: { targetVol: number };
      valuation?: { maxTilt: number; lookbackYears?: number };
      sentiment?: { maxTilt: number; lookbackDays: number; minObs: number };
      drift: { thresholdPp: number };
      earnings: { riskOffDaysBefore: number; scaleFactor: number; restoreDaysAfter: number };
    };
    execution: { startCashUsdt: number };
  };

  const run = await getLatestRun();
  const tickers: string[] = run?.tickers ?? [];
  const regimePoints = run ? await getRegimePoints(run.id) : [];
  const latest = regimePoints.at(-1) ?? null;

  // 先取持仓再取行情：换篮子后组合里可能还有旧标的，行情条必须覆盖并集
  const portfolio = await getPortfolio("paper");
  const heldTickers = portfolio.map((p) => p.ticker).filter((t) => t !== "CASH");
  const boardTickers = [...new Set([...tickers, ...heldTickers])];

  const [board, paperTrades, cover, nextEarn, preview, analog, earnWindowSet] = await Promise.all([
    getTickerBoard(boardTickers),
    // 全量取：定投次数、累计买卖等统计不能被 limit 悄悄截断；展示侧自行 slice
    getTrades("paper"),
    getEarningsCoverage(tickers),
    getNextEarnings(tickers),
    getExecutorPreview("paper"),
    run
      ? getArtifact<{ windows: { start: string; end: string; distance: number; fwd63: number | null; fwd126: number | null; fwd252: number | null }[]; asOf: string | null; note: string }>(run.id, "analog")
      : Promise.resolve(null),
    getEarningsWindowTickers(tickers, cfg.engines.earnings.riskOffDaysBefore, cfg.engines.earnings.restoreDaysAfter),
  ]);
  /** 估值锚引擎的数据源是否在位（sync-valuation.py 的产物） */
  const capeReady = existsSync("../data/valuation/cape.csv");

  /** 情绪引擎的数据源（sync-news.py 的产物）：最新读数与累计天数（历史无法回填，逐日积累） */
  let sentLast: { date: string; value: number } | null = null;
  let sentObs = 0;
  const sentPath = "../data/news/sentiment.csv";
  if (existsSync(sentPath)) {
    const lines = readFileSync(sentPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
    sentObs = Math.max(0, lines.length - 1);
    const last = lines.at(-1)?.split(",");
    const value = last ? Number(last[1]) : NaN;
    if (last?.[0] && Number.isFinite(value)) sentLast = { date: last[0], value };
  }
  const sentMinObs = cfg.engines.sentiment?.minObs ?? 40;

  /** 新闻情绪流数据（缺失/半截 JSON 都按未同步处理，不让首页炸） */
  let news: NewsFeed | null = null;
  const newsJsonPath = "../data/news/latest.json";
  if (existsSync(newsJsonPath)) {
    try {
      news = JSON.parse(readFileSync(newsJsonPath, "utf8")) as NewsFeed;
      if (!Array.isArray(news.items)) news = null;
    } catch {
      news = null;
    }
  }

  const px = Object.fromEntries(board.map((b) => [b.ticker, b]));
  const cash = portfolio.find((p) => p.ticker === "CASH")?.units ?? 0;
  const holdings = portfolio.filter((p) => p.ticker !== "CASH");
  /** 持仓中拿不到最新行情的标的：按 0 计会静默低估净值，必须显式标出来 */
  const missingPx = holdings.filter((p) => !px[p.ticker]?.close).map((p) => p.ticker);
  const equity = cash + holdings.reduce((a, p) => a + p.units * (px[p.ticker]?.close ?? 0), 0);
  const startCash = cfg.execution.startCashUsdt;
  // 定投轮次按"不同日期"计（一天一轮、一轮多笔），不是成交笔数
  const dcaDates = new Set(paperTrades.filter((t) => parseDrivers(t.reason).includes("dca")).map((t) => t.date));
  const dcaCount = dcaDates.size;
  const netInvested = startCash + dcaCount * cfg.engines.dca.amountUsdt;
  // 收益率必须对"累计投入"算：旧公式 equity/startCash 把每周 $50 入金算成了盈利
  const pnl = equity > 0 && netInvested > 0 ? equity / netInvested - 1 : 0;
  const cashWeight = equity > 0 ? cash / equity : 0;

  const e = cfg.engines;
  // 目标仓位以四层合成的最终值为准（体制 × 波动率 × 估值 × 情绪），而不是只看体制档
  const targetFinal = preview?.composition.final ?? latest?.equity_target ?? 0;
  const cashTarget = 1 - targetFinal;
  const targetEach = tickers.length ? targetFinal / (tickers.length || 1) : 0;
  /** 财报窗口内的标的：前 riskOffDaysBefore 天 ~ 后 restoreDaysAfter 天，目标权重缩放 */
  const earnWindow = new Map(nextEarn.map((n) => [n.ticker, n]));
  const inWindow = (t: string) => earnWindowSet.has(t);
  const targetOf = (t: string) => (tickers.includes(t) ? targetEach * (inWindow(t) ? e.earnings.scaleFactor : 1) : 0);
  const inWindowCount = [...earnWindowSet].filter((t) => tickers.includes(t)).length;

  // 逐标的现金流（与回测 positions 同口径）：累计买入含买入成本、累计卖出扣卖出成本，盈亏不含现金利息
  const flowByTicker = new Map<string, { bought: number; sold: number; fills: number }>();
  for (const tr of paperTrades) {
    const f = flowByTicker.get(tr.ticker) ?? { bought: 0, sold: 0, fills: 0 };
    const cost = tr.costUsdt ?? 0;
    if (tr.units_delta > 0) f.bought += tr.notional_usdt + cost;
    else f.sold += tr.notional_usdt - cost;
    f.fills += 1;
    flowByTicker.set(tr.ticker, f);
  }
  const rows = holdings
    .map((p) => {
      const b = px[p.ticker];
      const value = p.units * (b?.close ?? 0);
      const weight = equity > 0 ? value / equity : 0;
      const tgt = targetOf(p.ticker);
      const f = flowByTicker.get(p.ticker) ?? { bought: 0, sold: 0, fills: 0 };
      const pnl = value + f.sold - f.bought;
      return {
        ticker: p.ticker, units: p.units, close: b?.close ?? 0, value, weight, tgt, drift: (weight - tgt) * 100, b,
        bought: f.bought, sold: f.sold, pnl, ret: f.bought > 0 ? pnl / f.bought : null, fills: f.fills,
      };
    })
    .sort((a, b) => b.value - a.value);
  const maxDrift = rows.reduce((m, r) => Math.max(m, Math.abs(r.drift)), 0);
  const drifted = rows.filter((r) => Math.abs(r.drift) > e.drift.thresholdPp).length;

  const nextEarnLabel = nextEarn[0] ? `${nextEarn[0].ticker} T-${nextEarn[0].daysAway}` : "—";

  const nextFriday = (() => {
    const now = new Date();
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    d.setUTCDate(d.getUTCDate() + ((5 - d.getUTCDay() + 7) % 7 || 7));
    return d.toISOString().slice(0, 10);
  })();
  /** 综合分到最近一次切换的边沿距离——"引擎现在离动作有多远" */
  const score = latest?.score ?? 0;
  const regime = latest?.regime ?? "neutral";
  /** 距下一次体制切换的"余量"：极态看回落内沿，中性看最近的外沿。正数=还有距离 */
  const edge = (() => {
    if (regime === "riskOn") return { key: "toNeutralDown" as EdgeKey, label: dict.zh.edge.toNeutralDown, v: score - e.regime.scoreRelease };
    if (regime === "riskOff") return { key: "toNeutralUp" as EdgeKey, label: dict.zh.edge.toNeutralUp, v: e.regime.scoreRelease - score };
    const up = e.regime.scoreHigh - score;
    const down = score - e.regime.scoreLow;
    return up <= down
      ? { key: "toRiskOn" as EdgeKey, label: dict.zh.edge.toRiskOn, v: up }
      : { key: "toRiskOff" as EdgeKey, label: dict.zh.edge.toRiskOff, v: down };
  })();
  const switches90 = (() => {
    const cut = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
    let n = 0;
    for (let i = 1; i < regimePoints.length; i++) {
      if (regimePoints[i].date < cut) continue;
      if (regimePoints[i].regime !== regimePoints[i - 1].regime) n++;
    }
    return n;
  })();

  const volMultNow = preview?.composition.volMult ?? null;
  const tiltNow = preview?.composition.tilt ?? null;
  const sentNow = preview?.composition.sentTilt ?? null;

  return {
    cfg,
    e,
    run,
    tickers,
    regimePoints,
    latest,
    board,
    cover,
    nextEarn,
    earnWindow,
    inWindow,
    inWindowCount,
    paperTrades,
    preview,
    analog,
    capeReady,
    missingPx,
    cash,
    cashWeight,
    cashTarget,
    equity,
    startCash,
    netInvested,
    pnl,
    targetFinal,
    targetEach,
    rows,
    maxDrift,
    drifted,
    nextEarnLabel,
    nextFriday,
    dcaCount,
    score,
    regime,
    edge,
    switches90,
    volMultNow,
    tiltNow,
    sentLast,
    sentObs,
    sentMinObs,
    sentNow,
    news,
  };
}
