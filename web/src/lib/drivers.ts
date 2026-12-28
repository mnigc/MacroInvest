export type Driver = "seed" | "dca" | "regime" | "volTarget" | "valuation" | "sentiment" | "retarget" | "drift" | "earnings";

/**
 * trades.reason 存的是全部触发引擎（逗号分隔）——一笔周五恰逢体制切换的调仓
 * 同时由两个引擎触发，归因必须把它们都显示出来，否则"每个引擎贡献了多少"不成立。
 */
import { dict, type Lang } from "../i18n";

export const DRIVER_LABEL: Record<Driver, string> = {
  seed: dict.zh.driver.seed,
  dca: dict.zh.driver.dca,
  regime: dict.zh.driver.regime,
  volTarget: dict.zh.driver.volTarget,
  valuation: dict.zh.driver.valuation,
  sentiment: dict.zh.driver.sentiment,
  retarget: dict.zh.driver.retarget,
  drift: dict.zh.driver.drift,
  earnings: dict.zh.driver.earnings,
};

export function driverLabel(lang: Lang, driver: Driver | string): string {
  return (dict[lang].driver as Record<string, string>)[driver] ?? driver;
}

const ALL: string[] = ["seed", "dca", "regime", "volTarget", "valuation", "sentiment", "retarget", "drift", "earnings"];

export function parseDrivers(reason: string): Driver[] {
  return reason
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is Driver => ALL.includes(s));
}
