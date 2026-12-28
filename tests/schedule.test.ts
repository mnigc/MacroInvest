import { describe, expect, it } from "vitest";
import { dateOnly } from "../src/data/stats.js";
import { isoWeekKey, isWeeklyDcaDay, isFriday } from "../src/data/schedule.js";

describe("数据库日期解析", () => {
  it("本地零点的 Date 必须还原为同一自然日（回归：东半球时区 toISOString 整体提前一天）", () => {
    // node-postgres 把 date 列解析为本地零点：2020-04-01 → new Date(2020, 3, 1, 0, 0, 0)
    const fromPg = new Date(2020, 3, 1, 0, 0, 0);
    expect(fromPg.getHours()).toBe(0);
    expect(dateOnly(fromPg)).toBe("2020-04-01");
    expect(dateOnly("2020-04-01")).toBe("2020-04-01");
    expect(dateOnly(new Date(2023, 11, 31))).toBe("2023-12-31");
  });
});

describe("周频定投日（周五休市前补）", () => {
  it("普通周的周五就是定投日", () => {
    expect(isFriday("2024-01-05")).toBe(true);
    expect(isWeeklyDcaDay("2024-01-05", "2024-01-08")).toBe(true);
    expect(isWeeklyDcaDay("2024-01-04", "2024-01-05")).toBe(false);
  });

  it("周五休市（如 Good Friday）时提前到该周最后一个交易日", () => {
    // 2024-01-05 周五缺失，周四 01-04 的下一个交易日是下周一 01-08
    expect(isWeeklyDcaDay("2024-01-04", "2024-01-08")).toBe(true);
    expect(isoWeekKey("2024-01-04")).toBe(isoWeekKey("2024-01-05"));
    expect(isoWeekKey("2024-01-08")).not.toBe(isoWeekKey("2024-01-05"));
  });

  it("数据末尾尚未走完的残周不提前定投", () => {
    expect(isWeeklyDcaDay("2024-01-17", undefined)).toBe(false);
  });

  it("周末永远不是定投日（即使下一个日历项落在下一周）", () => {
    expect(isWeeklyDcaDay("2024-01-07", "2024-01-08")).toBe(false);
  });
});
