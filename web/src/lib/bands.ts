export interface Band {
  start: string;
  end: string;
  regime: string;
}

/** 把逐日体制序列压缩成连续色带（相邻同体制日期合并为一段） */
export function regimeBands(dates: string[], regimes: string[]): Band[] {
  const bands: Band[] = [];
  let startIdx = 0;
  for (let i = 1; i <= regimes.length; i++) {
    const prev = regimes[i - 1];
    const cur = regimes[i];
    if (i === regimes.length || cur !== prev) {
      if (prev !== undefined) {
        bands.push({
          start: dates[startIdx] as string,
          end: dates[i - 1] as string,
          regime: prev,
        });
      }
      startIdx = i;
    }
  }
  return bands;
}

export const REGIME_COLOR: Record<string, string> = {
  riskOn: "rgba(224, 104, 74, 0.075)",
  neutral: "rgba(127, 168, 217, 0.055)",
  riskOff: "rgba(95, 184, 154, 0.085)",
};

import { dict, type Lang } from "../i18n";

export const REGIME_LABEL: Record<string, string> = {
  riskOn: dict.zh.regime.riskOn,
  neutral: dict.zh.regime.neutral,
  riskOff: dict.zh.regime.riskOff,
};

/** 按语言取体制标签；未知体制回退为原值 */
export function regimeLabel(lang: Lang, regime: string): string {
  const r = dict[lang].regime as Record<string, string>;
  return r[regime] ?? regime;
}
