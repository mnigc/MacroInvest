import { describe, expect, it } from "vitest";
import { mergeSp500History } from "../src/data/fred.js";

describe("SP500 本地扩展历史合并", () => {
  it("只拼接早于 FRED 首个观测的日期，且不重复", () => {
    const trend = [
      { date: "2016-12-27", value: 2268.88 },
      { date: "2016-12-28", value: 2249.92 },
    ];
    const merged = mergeSp500History(trend, "data/macro/sp500_hist.csv");
    expect(merged[0]?.date).toBe("2014-01-02");
    expect(merged.at(-1)?.date).toBe("2016-12-28");
    expect(merged.filter((p) => p.date === "2016-12-27")).toHaveLength(1);
    expect(merged.some((p) => p.date === "2016-12-26")).toBe(false);
  });

  it("扩展文件缺失时原样返回", () => {
    const trend = [{ date: "2016-12-27", value: 2268.88 }];
    expect(mergeSp500History(trend, "data/macro/does-not-exist.csv")).toEqual(trend);
  });
});
