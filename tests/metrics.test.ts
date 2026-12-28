import { describe, expect, it } from "vitest";
import { computeMetrics, monthlyReturns, twrIndex, xirr } from "../src/backtest/metrics.js";

const days = (start: string, n: number) =>
  Array.from({ length: n }, (_, i) => new Date(Date.parse(start) + i * 86_400_000).toISOString().slice(0, 10));

describe("TWR 指标口径", () => {
  it("只入金不涨跌：净值翻倍但 TWR 收益为 0（旧口径会算成 +100%）", () => {
    // 每天净值因入金增加 100，价格部分不变
    const dates = days("2024-01-01", 11);
    const equity = dates.map((date, i) => ({ date, value: 1000 + i * 100 }));
    const flows = dates.slice(1).map((date) => ({ date, amount: 100 }));
    const twr = twrIndex(equity, flows);
    expect(twr.at(-1)!.value).toBeCloseTo(1, 10);
    const m = computeMetrics(equity, { flows });
    expect(m.totalReturn).toBeCloseTo(0, 10);
    expect(m.cagr).toBeCloseTo(0, 10);
    expect(m.endingValue).toBe(2000);
    expect(m.contributed).toBe(1000);
  });

  it("真实涨跌 + 入金混合：TWR 只反映市场收益（每日 +1% 不受入金干扰）", () => {
    const dates = days("2024-01-01", 22);
    const flows = [{ date: dates[5]!, amount: 1000 }, { date: dates[10]!, amount: 500 }];
    const flowAt = new Map(flows.map((f) => [f.date, f.amount]));
    let v = 10_000;
    const equity = dates.map((date, i) => {
      // 入金是收盘价成交：先涨跌、再加入现金
      if (i > 0) v = v * 1.01 + (flowAt.get(date) ?? 0);
      return { date, value: v };
    });
    const m = computeMetrics(equity, { flows });
    const expected = Math.pow(1.01, 21) - 1;
    expect(m.totalReturn).toBeCloseTo(expected, 8);
    // 资金加权低于 TWR：大额入金发生在后段
    expect(m.moneyWeighted).toBeGreaterThan(0);
  });

  it("收盘入金不计当日收益（旧口径把入金当作日初投入，稀释了当日涨幅）", () => {
    // 前一日净值 1000，当日市场 +10% → 1100，收盘再入金 500 → 1600
    const equity = [
      { date: "2024-01-01", value: 1000 },
      { date: "2024-01-02", value: 1600 },
    ];
    const flows = [{ date: "2024-01-02", amount: 500 }];
    expect(twrIndex(equity, flows)[1]!.value).toBeCloseTo(1.1, 10);
    expect(computeMetrics(equity, { flows }).totalReturn).toBeCloseTo(0.1, 10);
  });

  it("XIRR：单笔投入一年后翻倍 → 100%", () => {
    expect(xirr([{ t: 0, amount: -100 }, { t: 1, amount: 200 }])).toBeCloseTo(1, 6);
  });

  it("月度收益基于 TWR 指数：纯入金月份收益为 0", () => {
    const equity = [
      { date: "2024-01-31", value: 1000 },
      { date: "2024-02-29", value: 2000 },
      { date: "2024-03-31", value: 2000 },
    ];
    const flows = [{ date: "2024-02-29", amount: 1000 }];
    const rows = monthlyReturns(equity, { flows });
    const feb = rows.find((r) => r.year === "2024")!.months[1];
    expect(feb).toBeCloseTo(0, 12);
    const mar = rows.find((r) => r.year === "2024")!.months[2];
    expect(mar).toBeCloseTo(0, 12);
  });
});
