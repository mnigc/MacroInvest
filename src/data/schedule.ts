/** 周频调度的日期工具：定投按"周五收盘"执行，遇周五休市则顺延到该周最后一个交易日（前补）。 */

export const isFriday = (date: string): boolean => new Date(`${date}T00:00:00Z`).getUTCDay() === 5;

/** ISO 周键（周一为起点）：同一 ISO 周内的日期返回同一个键 */
export function isoWeekKey(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const back = (d.getUTCDay() + 6) % 7; // 周一 = 0
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}

/**
 * 是否为本周定投日：周五本身，或周五休市时该周的最后一个交易日。
 * nextTradingDate 为日历中紧邻的下一个交易日（没有则传 undefined）：
 * 若下一交易日落在下一 ISO 周，说明 date 已是本周最后一个交易日。
 * 数据末尾尚未走完的残周不算（下一交易日缺失 → 非周五返回 false）。
 */
export function isWeeklyDcaDay(date: string, nextTradingDate: string | undefined): boolean {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (dow === 5) return true;
  if (dow === 0 || dow === 6) return false; // 周末本身不是交易日（防合成日历把周末当交易日）
  if (nextTradingDate === undefined) return false;
  return isoWeekKey(nextTradingDate) !== isoWeekKey(date);
}
