/**
 * 大师持仓同步：npm run sync-holdings
 *
 * 数据源：SEC EDGAR Form 13F（官方一手披露，免费、无密钥，仅要求 User-Agent 与 ≤10 req/s）。
 * 流程：
 *  1. config/gurus.json 精选管理人 → submissions API 找各自全部 13F-HR / 13F-HR/A；
 *  2. 取最近 N 个报告期（默认 12 季），逐份下载 cover page 与信息表 XML（本地 .cache/sec 缓存，
 *     重复运行不再打 SEC）；解析、按 filing 日期折算美元（2023-01-03 前为千美元）；
 *  3. 修正件：RESTATEMENT 整表替换，NEW HOLDINGS 追加进原表；同 (cusip, putCall) 多行合并；
 *  4. 整期替换写 guru_filings / guru_holdings（事务），并核对合计市值 vs cover page；
 *  5. CUSIP → ticker：先查本地种子表 data/cusip_tickers.csv（源自 edgartools 打包的 ct.pq，MIT，只补空缺），
 *     再用 OpenFIGI 补剩余（结果缓存进 cusip_map，下次只查新出现的 CUSIP；
 *     有 OPENFIGI_API_KEY 时批量 100 项，否则 10 项 / 2.6 秒）。
 *
 * 常用参数：
 *   --quarters=12        每个管理人取最近几个报告期（默认 12）
 *   --only=slug1,slug2   只同步指定管理人（本地调试）
 *   --map-budget=600     本次最多映射多少个未映射 CUSIP（按累计市值从高到低）
 *   --map-only           只补 CUSIP 映射，不重抓 13F（配合 --map-budget 分批补；--map-budget=0 只应用本地种子表）
 *   --no-map             跳过 CUSIP 映射
 *   --dry-run            只抓取解析、不写库
 *
 * 13F 只含多头 13(f) 证券、季度滞后 45 天；数据自报，SEC 不保证准确。
 */
import "dotenv/config";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  aggregateHoldings,
  parseCoverPage,
  parseInfoTableXml,
  quarterLabel,
  toUsdRows,
  valueScaleForFiling,
  type ParsedHolding,
} from "../src/holdings/parse.js";
import { initSchema } from "../src/db/index.js";
import {
  applyCusipSeed,
  fixValueUnits,
  refreshGuruMetrics,
  replaceGuruPeriod,
  saveCusipMap,
  unmappedCusips,
  upsertGuru,
  type CusipMapRecord,
  type GuruConfig,
  type GuruFilingRecord,
} from "../src/db/guru.js";

/* ---------- 参数 ---------- */
function arg(name: string, fallback = ""): string {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : "true";
}
const QUARTERS = Math.max(1, Number(arg("quarters", "12")) || 12);
const ONLY = arg("only").split(",").map((s) => s.trim()).filter(Boolean);
const MAP_BUDGET = Number(arg("map-budget", "600"));
const NO_MAP = arg("no-map") === "true";
const MAP_ONLY = arg("map-only") === "true";
const DRY = arg("dry-run") === "true";

const SEC_UA = process.env.SEC_USER_AGENT || "MacroInvest research macroinvest@soulcreator.cn";
/** 全局节流：SEC 上限 10 req/s，这里压到 ~7.5 req/s */
const SEC_MIN_INTERVAL_MS = 135;
const CACHE_DIR = ".cache/sec";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ---------- SEC 抓取（节流 + 重试 + 本地缓存） ---------- */
let nextSlot = 0;

async function secGet(url: string, key: string): Promise<string> {
  const file = join(CACHE_DIR, key);
  if (existsSync(file)) return readFileSync(file, "utf8");
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const wait = nextSlot - Date.now();
    if (wait > 0) await sleep(wait);
    nextSlot = Date.now() + SEC_MIN_INTERVAL_MS;
    try {
      const res = await fetch(url, { headers: { "User-Agent": SEC_UA } });
      if (res.ok) {
        const text = await res.text();
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
        return text;
      }
      lastErr = new Error(`HTTP ${res.status} ${url}`);
      // 429/403（限流/UA 被拒）与 5xx：退避后重试；其余 4xx 直接失败
      if (res.status === 429 || res.status === 403 || res.status >= 500) {
        await sleep(5000 * (attempt + 1));
        continue;
      }
      throw lastErr;
    } catch (e) {
      lastErr = e;
      await sleep(2000 * (attempt + 1));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/* ---------- 申报发现 ---------- */
interface FilingRef {
  cik: string;
  accession: string;
  form: string;
  filingDate: string;
  reportDate: string;
  primaryDocument: string;
}

interface SubmissionsRec {
  form?: string[];
  filingDate?: string[];
  reportDate?: string[];
  accessionNumber?: string[];
  primaryDocument?: string[];
}

async function list13f(cik: string): Promise<FilingRef[]> {
  const out: FilingRef[] = [];
  const collect = (rec: SubmissionsRec | undefined) => {
    if (!rec?.form) return;
    for (let i = 0; i < rec.form.length; i++) {
      const form = rec.form[i] ?? "";
      if (!form.startsWith("13F")) continue;
      const reportDate = rec.reportDate?.[i] ?? "";
      const accession = rec.accessionNumber?.[i] ?? "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate) || !accession) continue;
      out.push({
        cik,
        accession,
        form,
        filingDate: rec.filingDate?.[i] ?? "",
        reportDate,
        primaryDocument: rec.primaryDocument?.[i] ?? "",
      });
    }
  };
  const main = JSON.parse(await secGet(`https://data.sec.gov/submissions/CIK${cik}.json`, `submissions/${cik}.json`)) as {
    filings?: { recent?: SubmissionsRec; files?: { name: string }[] };
  };
  collect(main.filings?.recent);
  for (const f of main.filings?.files ?? []) {
    const extra = JSON.parse(await secGet(`https://data.sec.gov/submissions/${f.name}`, `submissions/${f.name}`)) as SubmissionsRec;
    collect(extra);
  }
  return out;
}

interface FilingDocs {
  coverXml: string;
  infoXml: string;
  infoName: string;
  indexUrl: string;
}

/** 取一份 13F 的 cover page 与信息表 XML：文件清单走单份 filing 的 index.json，信息表按内容特征挑 */
async function fetchFilingDocs(ref: FilingRef): Promise<FilingDocs> {
  const cikNum = String(Number(ref.cik));
  const acc = ref.accession.replace(/-/g, "");
  const base = `https://www.sec.gov/Archives/edgar/data/${cikNum}/${acc}`;
  const idx = JSON.parse(await secGet(`${base}/index.json`, `index/${acc}.json`)) as {
    directory?: { item?: { name: string; size?: string | number }[] };
  };
  const items = (idx.directory?.item ?? []).map((it) => ({ name: it.name, size: Number(it.size ?? 0) || 0 }));
  const xmls = items.filter(
    (it) => /\.xml$/i.test(it.name) && !/primary_doc/i.test(it.name) && !/^xslForm13F/i.test(it.name) && !/FilingSummary|R\d+\.xml$/i.test(it.name),
  );
  const info = xmls.find((it) => /infotable/i.test(it.name)) ?? [...xmls].sort((a, b) => b.size - a.size)[0];
  if (!info) throw new Error(`index.json 中找不到信息表 XML（${items.map((i) => i.name).join(", ")}）`);
  const coverName = items.find((it) => /primary_doc\.xml$/i.test(it.name))?.name ?? "primary_doc.xml";
  const coverXml = await secGet(`${base}/${coverName}`, `doc/${acc}/${coverName}`);
  const infoXml = await secGet(`${base}/${info.name}`, `doc/${acc}/${info.name}`);
  return { coverXml, infoXml, infoName: info.name, indexUrl: `${base}/` };
}

/* ---------- 单管理人同步 ---------- */
interface Snapshot {
  period: string;
  ref: FilingRef;
  amendmentType: string | null;
  managerName: string | null;
  rows: ParsedHolding[];
  merged: boolean;
  docs: FilingDocs;
  coverTotal: number | null;
  coverScale: number;
}

interface GuruResult {
  slug: string;
  periods: { period: string; total: number; count: number; filingDate: string; amendment: string | null }[];
  failed: string[];
}

async function syncGuru(g: GuruConfig, sortOrder: number): Promise<GuruResult> {
  const res: GuruResult = { slug: g.slug, periods: [], failed: [] };
  let filings: FilingRef[] = [];
  for (const cik of g.ciks) filings = filings.concat(await list13f(cik));
  // 只要持仓报告（13F-NT 是通知，持仓在别的管理人那里）；同一报告期把修正件排在后面
  filings = filings
    .filter((f) => f.form === "13F-HR" || f.form === "13F-HR/A")
    .sort((a, b) =>
      a.reportDate !== b.reportDate
        ? a.reportDate > b.reportDate
          ? -1
          : 1
        : a.filingDate !== b.filingDate
          ? a.filingDate < b.filingDate
            ? -1
            : 1
          : a.accession < b.accession
            ? -1
            : 1,
    );
  const byPeriod = new Map<string, FilingRef[]>();
  for (const f of filings) {
    const list = byPeriod.get(f.reportDate);
    if (list) list.push(f);
    else byPeriod.set(f.reportDate, [f]);
  }
  const periods = [...byPeriod.keys()].sort().reverse().slice(0, QUARTERS);

  for (const periodKey of periods) {
    const refs = (byPeriod.get(periodKey) ?? []).sort((a, b) =>
      a.filingDate !== b.filingDate ? (a.filingDate < b.filingDate ? -1 : 1) : a.accession < b.accession ? -1 : 1,
    );
    let snap: Snapshot | null = null;
    for (const ref of refs) {
      try {
        const docs = await fetchFilingDocs(ref);
        const cover = parseCoverPage(docs.coverXml);
        const scale = valueScaleForFiling(ref.filingDate);
        const parsed = parseInfoTableXml(docs.infoXml);
        if (!parsed.length) throw new Error(`信息表解析出 0 行（${docs.infoName}）`);
        if (cover.tableEntryTotal !== null && cover.tableEntryTotal > 0 && Math.abs(parsed.length - cover.tableEntryTotal) / cover.tableEntryTotal > 0.01) {
          console.warn(
            `  ⚠ ${g.slug} ${quarterLabel(periodKey)}: 信息表 ${parsed.length} 行 vs cover tableEntryTotal ${cover.tableEntryTotal}（差 ${parsed.length - cover.tableEntryTotal} 行）`,
          );
        }
        const usdRows = toUsdRows(parsed, scale);
        const type = cover.isAmendment ? cover.amendmentType || "RESTATEMENT" : null;
        const base: Omit<Snapshot, "rows" | "merged"> = {
          period: cover.periodOfReport || periodKey,
          ref,
          amendmentType: type,
          managerName: cover.managerName || null,
          docs,
          coverTotal: cover.tableValueTotal,
          coverScale: scale,
        };
        if (cover.isAmendment && type?.includes("NEW") && snap) {
          // NEW HOLDINGS：原表 + 新增持仓（两表各自已折算成美元）
          snap = { ...base, rows: snap.rows.concat(usdRows), merged: true };
        } else {
          // 首次申报 / RESTATEMENT / 未知修正类型：以最新一份完整表为准
          snap = { ...base, rows: usdRows, merged: false };
        }
      } catch (e) {
        res.failed.push(`${periodKey} ${ref.form} ${ref.accession}: ${(e as Error).message}`);
      }
    }
    if (!snap) continue;

    const s: Snapshot = snap;
    const agg = aggregateHoldings(s.rows);
    const total = agg.reduce((sum, h) => sum + h.valueUsd, 0);
    if (s.coverTotal !== null && !s.merged) {
      const expect = s.coverTotal * s.coverScale;
      if (expect > 0 && Math.abs(total - expect) / expect > 0.01) {
        console.warn(`  ⚠ ${g.slug} ${quarterLabel(s.period)}: 持仓合计 $${Math.round(total / 1e6)}M vs cover 表合计 $${Math.round(expect / 1e6)}M（偏差 >1%）`);
      }
    }
    const rec: GuruFilingRecord = {
      slug: g.slug,
      period: s.period,
      accession: s.ref.accession,
      cik: s.ref.cik,
      formType: s.ref.form,
      filingDate: s.ref.filingDate,
      amendmentType: s.amendmentType,
      managerName: s.managerName,
      holdingsCount: agg.length,
      totalValueUsd: total,
      sourceUrl: s.docs.indexUrl,
    };
    if (!DRY) {
      await upsertGuru(g, sortOrder);
      await replaceGuruPeriod(rec, agg);
    }
    res.periods.push({ period: s.period, total, count: agg.length, filingDate: s.ref.filingDate, amendment: s.amendmentType });
  }
  return res;
}

/* ---------- CUSIP → ticker（OpenFIGI） ---------- */
interface FigiItem {
  figi?: string;
  name?: string;
  ticker?: string;
  exchCode?: string;
  securityType?: string;
  marketSector?: string;
}

function pickFigi(data: FigiItem[]): FigiItem | null {
  const equity = data.filter((d) => d.ticker && d.ticker.trim() && d.marketSector === "Equity");
  const us = equity.find((d) => d.exchCode === "US") ?? equity.find((d) => ["UN", "UW", "UQ"].includes(d.exchCode ?? ""));
  return us ?? equity[0] ?? data.find((d) => d.ticker) ?? null;
}

/** 本地 CUSIP→ticker 种子表（两列 CSV：cusip,ticker） */
function loadCusipSeed(): { cusip: string; ticker: string }[] {
  const path = "data/cusip_tickers.csv";
  if (!existsSync(path)) return [];
  const out: { cusip: string; ticker: string }[] = [];
  for (const line of readFileSync(path, "utf8").split(/\r?\n/).slice(1)) {
    const [cusip, ticker] = line.split(",");
    if (cusip && ticker) out.push({ cusip: cusip.trim(), ticker: ticker.trim() });
  }
  return out;
}

async function mapCusips(): Promise<void> {
  if (NO_MAP) return;
  // 先查本地种子表（data/cusip_tickers.csv，源自 edgartools 打包的 ct.pq，MIT），只补空缺，省掉 OpenFIGI 配额
  const seed = loadCusipSeed();
  if (seed.length) {
    const filled = await applyCusipSeed(seed);
    console.log(`CUSIP 映射：本地种子表 ${seed.length} 条 → 补齐 ${filled} 个`);
  }
  if (MAP_BUDGET <= 0) return;
  const cusips = await unmappedCusips(MAP_BUDGET);
  if (!cusips.length) {
    console.log("CUSIP 映射：无待映射项");
    return;
  }
  const key = process.env.OPENFIGI_API_KEY || "";
  const batch = key ? 100 : 10;
  // 无 key：25 req/min；有 key：25 req/10s。留足余量
  const delay = key ? 500 : 2550;
  let mapped = 0;
  let unmapped = 0;
  let pending = 0;
  console.log(`CUSIP 映射：待查 ${cusips.length} 个（OpenFIGI，批量 ${batch}${key ? "，带 key" : "，无 key"}）`);
  for (let i = 0; i < cusips.length; i += batch) {
    const chunk = cusips.slice(i, i + batch);
    let body: Array<{ data?: FigiItem[]; error?: string }> | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch("https://api.openfigi.com/v3/mapping", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(key ? { "X-OPENFIGI-APIKEY": key } : {}) },
          body: JSON.stringify(chunk.map((c) => ({ idType: "ID_CUSIP", idValue: c }))),
        });
        if (res.status === 429) {
          await sleep(15_000 * (attempt + 1));
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        body = (await res.json()) as Array<{ data?: FigiItem[]; error?: string }>;
        break;
      } catch (e) {
        if (attempt === 2) console.warn(`  ⚠ OpenFIGI 失败（${(e as Error).message}），剩余 CUSIP 留待下次`);
        else await sleep(3000 * (attempt + 1));
      }
    }
    if (!body) {
      pending = cusips.length - i;
      break;
    }
    const records: CusipMapRecord[] = [];
    chunk.forEach((cusip, j) => {
      const item = body?.[j];
      if (!item) return;
      if (item.data?.length) {
        const best = pickFigi(item.data);
        if (best?.ticker) {
          records.push({
            cusip,
            ticker: best.ticker.trim().toUpperCase().replace(/\*+$/, ""),
            name: (best.name ?? "").trim() || null,
            exchange: best.exchCode ?? null,
            securityType: best.securityType ?? null,
            status: "mapped",
          });
          mapped++;
          return;
        }
      }
      // 明确查无结果才记为 unmapped，避免每轮重复查；网络/接口错误不入库
      const err = (item.error ?? "").toLowerCase();
      if (item.error === undefined || err.includes("no identifier") || err.includes("not found")) {
        records.push({ cusip, ticker: null, name: null, exchange: null, securityType: null, status: "unmapped" });
        unmapped++;
      } else {
        pending++;
      }
    });
    if (records.length && !DRY) await saveCusipMap(records);
    if (i + batch < cusips.length) await sleep(delay);
  }
  console.log(`CUSIP 映射完成：mapped ${mapped} · unmapped ${unmapped}${pending ? ` · 未决 ${pending}` : ""}`);
}

/* ---------- 主流程 ---------- */
async function main(): Promise<void> {
  if (MAP_ONLY) {
    if (DRY) throw new Error("--map-only 不能与 --dry-run 同用");
    await initSchema();
    await mapCusips();
    return;
  }
  const cfg = JSON.parse(readFileSync("config/gurus.json", "utf8")) as { managers: GuruConfig[] };
  let managers = cfg.managers;
  if (ONLY.length) managers = managers.filter((m) => ONLY.includes(m.slug));
  if (!managers.length) throw new Error(`config/gurus.json 中没有匹配的管理人（--only=${ONLY.join(",")}）`);

  if (!DRY) await initSchema();
  console.log(`大师持仓同步：${managers.length} 位管理人 · 近 ${QUARTERS} 个季度${DRY ? " · dry-run" : ""}`);

  const results: GuruResult[] = [];
  const okGurus: string[] = [];
  for (let i = 0; i < managers.length; i++) {
    const g = managers[i] as GuruConfig;
    const sortOrder = cfg.managers.indexOf(g);
    const t0 = Date.now();
    try {
      const r = await syncGuru(g, sortOrder);
      results.push(r);
      const latest = r.periods[0];
      if (latest) {
        okGurus.push(g.slug);
        console.log(
          `[${i + 1}/${managers.length}] ${g.slug}: ${r.periods.length} 期 · 最新 ${quarterLabel(latest.period)} $${(latest.total / 1e9).toFixed(2)}B / ${latest.count} 只${latest.amendment ? ` / ${latest.amendment}` : ""}${r.failed.length ? ` · 失败 ${r.failed.length}` : ""} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
        );
      } else {
        console.warn(`[${i + 1}/${managers.length}] ${g.slug}: 未取得任何报告期${r.failed.length ? `（${r.failed[0]}）` : ""}`);
      }
    } catch (e) {
      console.warn(`[${i + 1}/${managers.length}] ${g.slug}: 失败 ${(e as Error).message}`);
      results.push({ slug: g.slug, periods: [], failed: [`${(e as Error).message}`] });
    }
  }

  if (!DRY) {
    const fixes = await fixValueUnits();
    if (fixes.length) {
      console.log(`单位校正：${fixes.length} 个（期 × 管理人）申报金额单位与同季隐含价不符，已整期缩放`);
      for (const f of fixes.slice(0, 12)) {
        console.log(`  · ${f.slug} ${quarterLabel(f.period)} ×${f.factor}（隐含价比 ${f.ratio.toPrecision(2)}，重叠 ${f.overlap} 只）`);
      }
      if (fixes.length > 12) console.log(`  · … 另有 ${fixes.length - 12} 条`);
    }
    const metrics = await refreshGuruMetrics();
    console.log(`派生指标刷新：${metrics.length} 位 · ${metrics.reduce((n, m) => n + m.periods, 0)} 期（前十大 / 换手 / 环比）`);
  }
  if (!DRY) await mapCusips();

  const failedPeriods = results.reduce((n, r) => n + r.failed.length, 0);
  console.log(`完成：${okGurus.length}/${managers.length} 位有数据 · 共 ${results.reduce((n, r) => n + r.periods.length, 0)} 期入库${failedPeriods ? ` · 失败 ${failedPeriods} 份 filing` : ""}`);
  if (failedPeriods) {
    for (const r of results) for (const f of r.failed.slice(0, 3)) console.warn(`  ✗ ${r.slug} ${f}`);
  }
  const failedGurus = managers.length - okGurus.length;
  if (okGurus.length === 0 || failedGurus / managers.length > 0.2) {
    throw new Error(`同步失败率过高：${failedGurus}/${managers.length} 位管理人无数据`);
  }
}

await main();
