/**
 * 抓取 SP500 早期日线（2014-01-01 → 2016-12-31）写入 data/macro/sp500_hist.csv。
 *
 * 存在的原因：FRED 的 SP500 序列只保留近 10 年，而体制时间线有 822 个交易日预热，
 * 需要 2016 年的标普点位才能把投资窗口起点推到 2020-01-02。
 * 数据源用 Yahoo Finance chart API（^GSPC），与 FRED SP500 同一指数点位口径。
 *
 * 用法：node scripts/sync-sp500-history.mjs
 */
import { mkdirSync, writeFileSync } from "node:fs";

const FROM = "2014-01-01";
const TO = "2017-01-01";

const p1 = Math.floor(Date.parse(`${FROM}T00:00:00Z`) / 1000);
const p2 = Math.floor(Date.parse(`${TO}T00:00:00Z`) / 1000);
const url = `https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?period1=${p1}&period2=${p2}&interval=1d`;
const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
if (!res.ok) throw new Error(`Yahoo chart request failed: ${res.status}`);
const json = await res.json();
const r = json?.chart?.result?.[0];
const ts = r?.timestamp ?? [];
const closes = r?.indicators?.quote?.[0]?.close ?? [];

const byDate = new Map();
for (let i = 0; i < ts.length; i++) {
  const c = closes[i];
  if (c == null || !Number.isFinite(c) || c <= 0) continue;
  const d = new Date(ts[i] * 1000).toISOString().slice(0, 10);
  if (d < FROM || d >= TO) continue;
  byDate.set(d, c.toFixed(2));
}
const rows = [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]));
if (rows.length < 500) throw new Error(`unexpected row count: ${rows.length}`);
mkdirSync("data/macro", { recursive: true });
writeFileSync("data/macro/sp500_hist.csv", "date,value\n" + rows.map(([d, v]) => `${d},${v}`).join("\n") + "\n");
console.log(`wrote data/macro/sp500_hist.csv · ${rows.length} rows · ${rows[0][0]} → ${rows.at(-1)[0]}`);
