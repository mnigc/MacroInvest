import { describe, expect, it } from "vitest";
import { runBacktest, type BacktestConfig } from "../src/backtest/engine.js";
import type { RegimePoint } from "../src/strategy/regime.js";
import type { Point } from "../src/data/stats.js";

/** 从给定日期起生成 n 个连续日历日 */
function days(start: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => new Date(Date.parse(start) + i * 86_400_000).toISOString().slice(0, 10));
}

function timelineOf(dates: string[], equityTarget: number, regime: RegimePoint["regime"] = "riskOn"): RegimePoint[] {
  const signals = { liquidity: 0.5, volatility: 0.5, rates: 0.5, trend: 0.5, credit: 0.5 };
  return dates.map((date) => ({ date, score: 0.5, regime, equityTarget, signals, sahm: null, gateActive: false }));
}

function flatPrices(dates: string[], tickers: string[], value: number): Map<string, Point[]> {
  return new Map(tickers.map((t) => [t, dates.map((date) => ({ date, value }))]));
}

const base: BacktestConfig = {
  tickers: ["AAA", "BBB"],
  startCash: 10_000,
  dcaUsdt: 0,
  driftThresholdPp: 5,
  minTradeUsdt: 20,
  cost: { halfSpreadBps: 3, impactCoef: 0.02, flatBps: 15, earningsMult: 1.5 },
  engines: { dca: true, regime: true, volTarget: false, valuation: false, sentiment: false, drift: true, earnings: false },
  volTriggerPp: 10,
  valueTriggerPp: 5,
  sentTriggerPp: 5,
  earnings: { daysBefore: 2, daysAfter: 1, scale: 0.5 },
  earningsByTicker: new Map(),
};

describe("回测引擎", () => {
  it("高成本下买入受可用现金约束，净值与现金余额不得转负（回归：手续费未计入目标规模导致负现金）", () => {
    const dates = days("2024-01-01", 30);
    const result = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 1.0), {
      ...base,
      cost: { ...base.cost, flatBps: 500 }, // 极端 5% 成本，最容易暴露问题
      dcaUsdt: 500,
    });
    expect(result.trades.length).toBeGreaterThan(0);
    expect(result.finalWeights.cash).toBeGreaterThanOrEqual(0);
    for (const p of result.strategyEquity) expect(p.value).toBeGreaterThan(0);
  });

  it("定投日恰逢体制切换时，一笔交易同时记下两个触发引擎", () => {
    // 2024-01-05 是周五：T 日信号前移至 2024-01-04 起切到 riskOn（T 日信号 → T+1 成交，周五同时触发 dca + regime）
    const dates = days("2024-01-01", 8);
    const timeline: RegimePoint[] = dates.map((date, i) => ({
      date,
      score: 0.5,
      regime: i >= 3 ? "riskOn" : "neutral",
      equityTarget: i >= 3 ? 1.0 : 0.6,
      signals: { liquidity: 0.5, volatility: 0.5, rates: 0.5, trend: 0.5, credit: 0.5 },
      sahm: null,
      gateActive: false,
    }));
    const result = runBacktest(flatPrices(dates, base.tickers, 100), timeline, { ...base, dcaUsdt: 500 });
    const friday = result.trades.filter((t) => t.date === "2024-01-05");
    expect(friday.length).toBeGreaterThan(0);
    expect(friday[0]!.drivers).toEqual(expect.arrayContaining(["dca", "regime"]));
  });

  it("基准腿与策略腿同源自同一套现金流，且基准腿也计成本", () => {
    const dates = days("2024-01-01", 20);
    const noCost = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 1.0), {
      ...base,
      cost: { ...base.cost, flatBps: 0 },
    });
    const withCost = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 1.0), {
      ...base,
      cost: { ...base.cost, flatBps: 200 },
    });
    // 目标仓位与基准完全一致时，两腿首日建仓后净值差应只来自成本
    const firstDay = noCost.strategyEquity[0]!.value;
    expect(withCost.benchmarkEquity[0]!.value).toBeLessThan(firstDay);
  });

  it("成交量数据就位时冲击成本随单额放大：小单成本率低于大单", () => {
    const dates = days("2024-01-01", 40);
    const prices = flatPrices(dates, base.tickers, 100);
    const adv = new Map(base.tickers.map((t) => [t, dates.map((date) => ({ date, value: 100_000_000 }))]));
    const big = runBacktest(prices, timelineOf(dates, 1.0), {
      ...base,
      startCash: 5_000_000,
      cost: { ...base.cost, flatBps: 0, halfSpreadBps: 0, impactCoef: 1 },
      advDollars: adv,
    });
    const small = runBacktest(prices, timelineOf(dates, 1.0), {
      ...base,
      startCash: 10_000,
      cost: { ...base.cost, flatBps: 0, halfSpreadBps: 0, impactCoef: 1 },
      advDollars: adv,
    });
    const bigRate = big.costsPaid / 5_000_000;
    const smallRate = small.costsPaid / 10_000;
    expect(bigRate).toBeGreaterThan(smallRate);
  });

  it("现金计息：risk-off 长期持币时，计息腿的净值必须高于不计息腿", () => {
    const dates = days("2024-01-01", 120);
    const rates: Point[] = dates.map((date) => ({ date, value: 5 })); // 年化 5%
    const off = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 0), {
      ...base,
      engines: { ...base.engines, regime: true, dca: false },
    });
    const on = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 0), { ...base, cashRate: rates });
    expect(on.strategyEquity.at(-1)!.value).toBeGreaterThan(off.strategyEquity.at(-1)!.value);
  });

  it("现金计息按自然日间隔复利：周末跨 3 天也计 3 天息（回归：旧实现只乘 252 个交易日却除以 365）", () => {
    // 2024-01-01 周一起 15 个交易日（3 周），首末日跨 18 个自然日
    const dates: string[] = [];
    for (let d = new Date("2024-01-01T00:00:00Z"); dates.length < 15; d.setUTCDate(d.getUTCDate() + 1)) {
      const wd = d.getUTCDay();
      if (wd !== 0 && wd !== 6) dates.push(d.toISOString().slice(0, 10));
    }
    const rates: Point[] = dates.map((date) => ({ date, value: 5 }));
    const res = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 0), {
      ...base,
      startCash: 10_000,
      cashRate: rates,
      engines: { ...base.engines, regime: true, dca: false },
    });
    const expected = 10_000 * Math.pow(1 + 0.05 / 365, 18);
    expect(res.strategyEquity.at(-1)!.value).toBeCloseTo(expected, 6);
  });

  it("周五休市时定投前补到该周最后一个交易日，残周不提前注入", () => {
    // 缺 2024-01-05（周五）与 2024-01-19 之后的交易日：第一周只有周一~周四
    const dates = [
      "2024-01-01", "2024-01-02", "2024-01-03", "2024-01-04",
      "2024-01-08", "2024-01-09", "2024-01-10", "2024-01-11", "2024-01-12",
      "2024-01-15", "2024-01-16", "2024-01-17",
    ];
    const result = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 1.0), { ...base, dcaUsdt: 50 });
    for (const key of ["strategy", "benchmark", "benchmark6040"] as const) {
      expect(result.flows[key].map((f) => f.date)).toEqual(["2024-01-04", "2024-01-12"]);
    }
  });

  it("财报窗口内的标的目标被缩放，且逐笔成本被记录", () => {
    const dates = days("2024-01-01", 30);
    const earnings = new Map<string, string[]>([["AAA", [dates[10] as string]]]);
    const result = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 1.0), {
      ...base,
      engines: { ...base.engines, earnings: true },
      earningsByTicker: earnings,
    });
    expect(result.costsPaid).toBeGreaterThan(0);
    for (const t of result.trades) expect(t.costUsd).toBeGreaterThanOrEqual(0);
  });

  it("消融开关：regime 关闭时目标恒为全仓，波动率乘数参与合成", () => {
    const dates = days("2024-01-01", 30);
    const timeline = timelineOf(dates, 0.25, "riskOff");
    const noRegime = runBacktest(flatPrices(dates, base.tickers, 100), timeline, {
      ...base,
      engines: { ...base.engines, regime: false },
    });
    // 第 0 天没有前一日信号 → 目标为 0（空仓），第 1 天起生效
    expect(noRegime.targetSeries[0]!.value).toBe(0);
    expect(noRegime.targetSeries[1]!.value).toBe(1);
    const volMult = dates.map(() => 0.5 as number | undefined);
    const withVol = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 1.0), {
      ...base,
      engines: { ...base.engines, regime: false, volTarget: true },
      volMult,
    });
    expect(withVol.targetSeries[1]!.value).toBeCloseTo(0.5, 10);
  });

  it("情绪偏移跳变超过阈值 → 触发调仓并记 sentiment 驱动", () => {
    const dates = days("2024-01-01", 10);
    // 中性档 0.6：偏移 0 → 目标 0.6；第 5 天 signal 跳到 +0.2 → T+1（第 6 天）目标 0.72，必有真实调仓
    const sentTilt = dates.map((_, i) => (i < 5 ? 0 : 0.2) as number | undefined);
    const result = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 0.6, "neutral"), {
      ...base,
      engines: { ...base.engines, sentiment: true },
      sentTilt,
    });
    expect(result.targetSeries[6]!.value).toBeCloseTo(0.72, 10);
    const sentTrades = result.trades.filter((t) => t.date >= dates[6]! && t.drivers.includes("sentiment"));
    expect(sentTrades.length).toBeGreaterThan(0);
    // 首日建仓不该提前记 sentiment（彼时偏移还没动过）
    expect(result.trades[0]!.drivers).not.toContain("sentiment");
  });

  it("无前视：T 日信号只影响 T+1 的目标与成交", () => {
    const dates = days("2024-01-01", 8);
    const timeline: RegimePoint[] = dates.map((date, i) => ({
      date,
      score: 0.5,
      regime: i >= 3 ? "riskOn" : "neutral",
      equityTarget: i >= 3 ? 1.0 : 0.6,
      signals: { liquidity: 0.5, volatility: 0.5, rates: 0.5, trend: 0.5, credit: 0.5 },
      sahm: null,
      gateActive: false,
    }));
    const result = runBacktest(flatPrices(dates, base.tickers, 100), timeline, base);
    // 2024-01-04（i=3）信号切 riskOn，但当天目标仍按 i=2 的 0.6 执行
    expect(result.targetSeries[3]!.value).toBeCloseTo(0.6, 10);
    expect(result.targetSeries[4]!.value).toBeCloseTo(1.0, 10);
    const before = result.trades.filter((t) => t.date < dates[4]! && t.drivers.includes("regime"));
    expect(before.length).toBe(0);
  });

  it("三条腿收到相同的外部现金流，并在 flows 逐日记录", () => {
    const dates = days("2024-01-01", 12); // 含两个周五：01-05、01-12
    const result = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 1.0), { ...base, dcaUsdt: 500 });
    for (const key of ["strategy", "benchmark", "benchmark6040"] as const) {
      const flows = result.flows[key];
      expect(flows.map((f) => f.date)).toEqual(["2024-01-05", "2024-01-12"]);
      expect(flows.every((f) => f.amount === 500)).toBe(true);
    }
  });

  it("额外对照基准（ETF 等权）：同现金流独立建仓，后上市标的不阻塞建仓", () => {
    const dates = days("2024-01-01", 12); // 两个周五：01-05、01-12
    const ebTickers = ["ETF1", "ETF2"];
    const closes = new Map<string, Point[]>([
      ["ETF1", dates.map((date) => ({ date, value: 100 }))],
      // ETF2 第 5 个交易日才上市：之前定投只分给已上市标的，不能等齐所有标的再建仓
      ["ETF2", dates.slice(4).map((date) => ({ date, value: 50 }))],
    ]);
    const result = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 1.0), {
      ...base,
      dcaUsdt: 500,
      extraBenchmarks: [{ key: "etfBenchmark", label: "ETF 等权", tickers: ebTickers, closes }],
    });
    const eb = result.extraBenchmarks.etfBenchmark;
    expect(eb).toBeDefined();
    expect(eb!.equity).toHaveLength(dates.length);
    expect(eb!.flows.map((f) => f.date)).toEqual(["2024-01-05", "2024-01-12"]);
    expect(eb!.flows.map((f) => f.date)).toEqual(result.flows.strategy.map((f) => f.date));
    // 首日就建仓（不等 ETF2），净值因成本略低于初始金
    expect(eb!.equity[0]!.value).toBeGreaterThan(0);
    expect(eb!.equity[0]!.value).toBeLessThanOrEqual(base.startCash);
    // 价格恒定，期末净值 = 初始金 + 两笔定投 − 成本
    const end = eb!.equity.at(-1)!.value;
    expect(end).toBeGreaterThan(base.startCash + 1000 - 100);
    expect(end).toBeLessThan(base.startCash + 1000);
  });

  it("单标的盈亏：权重、收益与组合层对账一致（Σ标的盈亏 = 净值 − 累计投入）", () => {
    const dates = days("2024-01-01", 30);
    const prices = new Map<string, Point[]>([
      ["AAA", dates.map((date, i) => ({ date, value: 100 + i }))],
      ["BBB", dates.map((date, i) => ({ date, value: 100 - i * 0.5 }))],
    ]);
    const result = runBacktest(prices, timelineOf(dates, 1.0), { ...base, dcaUsdt: 500 });
    expect(result.positions.map((p) => p.ticker).sort()).toEqual(["AAA", "BBB"]);
    const finalEquity = result.strategyEquity.at(-1)!.value;
    const contributed = base.startCash + result.flows.strategy.reduce((a, f) => a + f.amount, 0);
    const sumPnl = result.positions.reduce((a, p) => a + p.pnl, 0);
    expect(sumPnl).toBeCloseTo(finalEquity - contributed, 6);
    for (const p of result.positions) {
      expect(p.value).toBeCloseTo(p.units * p.price, 6);
      expect(p.weight).toBeCloseTo(p.value / finalEquity, 10);
      expect(p.returnPct).not.toBeNull();
      expect(p.returnPct!).toBeCloseTo(p.pnl / p.bought, 10);
      expect(p.bought).toBeGreaterThan(0);
    }
    const aaa = result.positions.find((p) => p.ticker === "AAA")!;
    const bbb = result.positions.find((p) => p.ticker === "BBB")!;
    expect(aaa.returnPct!).toBeGreaterThan(0);
    expect(bbb.returnPct!).toBeLessThan(aaa.returnPct!);
  });

  it("sentiment 关闭时同样的偏移序列不影响目标", () => {
    const dates = days("2024-01-01", 10);
    const sentTilt = dates.map((_, i) => (i < 5 ? 0 : 0.2) as number | undefined);
    const result = runBacktest(flatPrices(dates, base.tickers, 100), timelineOf(dates, 0.6, "neutral"), {
      ...base,
      sentTilt,
    });
    // 第 0 天无前一日信号（目标 0），第 1 天起应恒为 0.6
    expect(result.targetSeries[0]!.value).toBe(0);
    for (const p of result.targetSeries.slice(1)) expect(p.value).toBeCloseTo(0.6, 10);
  });
});
