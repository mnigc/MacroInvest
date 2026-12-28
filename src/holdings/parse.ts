/**
 * SEC Form 13F 解析（纯函数，无 IO）：信息表 XML → 持仓行、cover page XML → 申报元数据。
 *
 * 口径（SEC EDGAR 13F XML 规范 / Form 13F Data Sets readme）：
 *  - 信息表每行 = 一个 CUSIP 的一次披露；同一 CUSIP 可因投资决策权 / 其他管理人不同而出现多行
 *    （伯克希尔的 ALLY 就是 3 行），所以入库前必须按 (cusip, putCall) 聚合股数与市值。
 *  - value 字段：2023-01-03 之前提交的 filing 以千美元计，之后以美元计——统一乘系数折算成美元。
 *  - 修正件 amendmentType：RESTATEMENT 整表替换；NEW HOLDINGS 只在原表上追加。
 */

export interface ReportedHolding {
  cusip: string;
  issuerName: string;
  titleOfClass: string;
  /** 原始申报值（未折算美元） */
  valueReported: number;
  shares: number;
  shareType: string;
  /** "" | "PUT" | "CALL" */
  putCall: string;
  discretion: string;
}

export interface ParsedHolding {
  cusip: string;
  issuerName: string;
  titleOfClass: string;
  /** 折算后的美元市值 */
  valueUsd: number;
  shares: number;
  shareType: string;
  putCall: string;
}

export interface CoverInfo {
  periodOfReport: string;
  isAmendment: boolean;
  amendmentType: string;
  reportType: string;
  managerName: string;
  tableEntryTotal: number | null;
  tableValueTotal: number | null;
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) return String.fromCodePoint(parseInt(body.slice(2), 16));
    if (body.startsWith("#")) return String.fromCodePoint(parseInt(body.slice(1), 10));
    return NAMED_ENTITIES[body] ?? m;
  });
}

/** 取一个标签的文本内容（容忍命名空间前缀、属性、自闭合、CDATA） */
export function tagText(block: string, name: string): string {
  const open = new RegExp(`<(?:[A-Za-z0-9]+:)?${name}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</(?:[A-Za-z0-9]+:)?${name}>)`);
  const m = open.exec(block);
  if (!m || m[1] === undefined) return "";
  let v = m[1].trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(v);
  if (cdata) v = cdata[1] ?? "";
  return decodeXmlEntities(v).trim();
}

function tagBlock(block: string, name: string): string {
  const re = new RegExp(`<(?:[A-Za-z0-9]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9]+:)?${name}>`);
  return re.exec(block)?.[1] ?? "";
}

const toNumber = (raw: string): number => {
  const cleaned = raw.replace(/[,\s]/g, "");
  if (!cleaned) return NaN;
  return Number(cleaned);
};

export function normalizeCusip(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9*@#]/g, "");
}

/** 以 2023-01-03 为界：之前提交的 filing 以千美元计，之后以美元计 */
export function valueScaleForFiling(filingDate: string): number {
  return filingDate < "2023-01-03" ? 1000 : 1;
}

/** SEC 的日期有两种写法：cover page 的 MM-DD-YYYY 与 submissions API 的 YYYY-MM-DD */
export function parseSecDate(raw: string): string | null {
  const s = raw.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[1]}-${m[2]}`;
  return null;
}

/** 报告期 → 季度标签：2026-09-30 → 2026Q3 */
export function quarterLabel(period: string): string {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(period);
  if (!m) return period;
  const q = Math.floor((Number(m[2]) - 1) / 3) + 1;
  return `${m[1]}Q${q}`;
}

/** 解析信息表 XML：返回逐行原始申报（未聚合、未折算美元） */
export function parseInfoTableXml(xml: string): ReportedHolding[] {
  const blocks = xml.match(/<(?:[A-Za-z0-9]+:)?infoTable\b[^>]*>[\s\S]*?<\/(?:[A-Za-z0-9]+:)?infoTable>/g) ?? [];
  const rows: ReportedHolding[] = [];
  for (const b of blocks) {
    const cusip = normalizeCusip(tagText(b, "cusip"));
    if (!cusip) continue;
    const shrsBlock = tagBlock(b, "shrsOrPrnAmt");
    const shares = toNumber(tagText(shrsBlock, "sshPrnamt"));
    const valueReported = toNumber(tagText(b, "value"));
    if (!Number.isFinite(shares) || shares <= 0) continue;
    if (!Number.isFinite(valueReported) || valueReported < 0) continue;
    const putCall = tagText(b, "putCall").toUpperCase();
    rows.push({
      cusip,
      issuerName: tagText(b, "nameOfIssuer"),
      titleOfClass: tagText(b, "titleOfClass"),
      valueReported,
      shares,
      shareType: tagText(shrsBlock, "sshPrnamtType").toUpperCase() || "SH",
      putCall: putCall === "PUT" || putCall === "CALL" ? putCall : "",
      discretion: tagText(b, "investmentDiscretion"),
    });
  }
  return rows;
}

/**
 * 原始申报行 → 美元口径行：value 按 filing 日期折算（2023-01-03 前千美元、之后美元）。
 * 两份 filing（原表 + 修正件）的折算系数可能不同，所以先各自折算，再合并聚合。
 */
export function toUsdRows(rows: ReportedHolding[], scale: number): ParsedHolding[] {
  return rows.map((r) => ({
    cusip: r.cusip,
    issuerName: r.issuerName,
    titleOfClass: r.titleOfClass,
    valueUsd: r.valueReported * scale,
    shares: r.shares,
    shareType: r.shareType,
    putCall: r.putCall,
  }));
}

/**
 * 聚合持仓：同 (cusip, putCall) 的多行合并（股数与市值相加，发行人名取最长的那个——
 * 同一发行人在不同行的写法偶有截断差异）。
 */
export function aggregateHoldings(rows: ParsedHolding[]): ParsedHolding[] {
  const map = new Map<string, ParsedHolding>();
  for (const r of rows) {
    const key = `${r.cusip}|${r.putCall}`;
    const hit = map.get(key);
    if (!hit) {
      map.set(key, { ...r });
    } else {
      hit.valueUsd += r.valueUsd;
      hit.shares += r.shares;
      if (r.issuerName.length > hit.issuerName.length) hit.issuerName = r.issuerName;
      if (!hit.titleOfClass && r.titleOfClass) hit.titleOfClass = r.titleOfClass;
      if (hit.shareType !== "SH" && r.shareType === "SH") hit.shareType = "SH";
    }
  }
  return [...map.values()];
}

/** 中位数（偶数个取中间两数均值）；空数组返回 null */
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/**
 * 单位错配判定：2023-01-03 起 13F 应以美元计，但仍有约 4% 的 filing 沿用千美元（反之亦然）。
 * ratio = 该 filing 隐含价 ÷ 同报告期其他管理人对同一 CUSIP 的隐含价中位数：
 *  ≈1 正常；≈0.001 → value 是千美元，需 ×1000；≈1000 → 以美元填了千美元表，需 ÷1000。
 */
export function unitFactorForRatio(ratio: number): number | null {
  if (!Number.isFinite(ratio) || ratio <= 0) return null;
  if (ratio < 0.01) return 1000;
  if (ratio > 100) return 0.001;
  return null;
}

/** 解析 cover page（primary_doc.xml）：报告期、是否修正、修正类型、管理人名称、表合计 */export function parseCoverPage(xml: string): CoverInfo {
  // 新版 schema 用 reportCalendarOrQuarter，旧版用 periodOfReport；两个都认
  const period = parseSecDate(tagText(xml, "periodOfReport") || tagText(xml, "reportCalendarOrQuarter")) ?? "";
  const isAmendment = /^true$/i.test(tagText(xml, "isAmendment"));
  const amendmentType = tagText(xml, "amendmentType").toUpperCase();
  const reportType = tagText(xml, "reportType");
  // 管理人名称在 <filingManager> 块内；同名标签 <name> 也出现在签名区，取 filingManager 块最稳
  const fm = tagBlock(xml, "filingManager");
  const managerName = tagText(fm, "name");
  const entries = toNumber(tagText(xml, "tableEntryTotal"));
  const value = toNumber(tagText(xml, "tableValueTotal"));
  return {
    periodOfReport: period,
    isAmendment,
    amendmentType,
    reportType,
    managerName,
    tableEntryTotal: Number.isFinite(entries) ? entries : null,
    tableValueTotal: Number.isFinite(value) ? value : null,
  };
}
