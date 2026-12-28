import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  aggregateHoldings,
  decodeXmlEntities,
  median,
  parseCoverPage,
  parseInfoTableXml,
  parseSecDate,
  quarterLabel,
  toUsdRows,
  unitFactorForRatio,
  valueScaleForFiling,
} from "../src/holdings/parse.js";

const INFO_XML = `<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">
  <infoTable>
    <nameOfIssuer>ALLY FINL INC</nameOfIssuer>
    <titleOfClass>COM</titleOfClass>
    <cusip>02005N100</cusip>
    <value>472572546</value>
    <shrsOrPrnAmt><sshPrnamt>12561737</sshPrnamt><sshPrnamtType>SH</sshPrnamtType></shrsOrPrnAmt>
    <investmentDiscretion>DFND</investmentDiscretion>
    <otherManager>4</otherManager>
    <votingAuthority><Sole>12561737</Sole><Shared>0</Shared><None>0</None></votingAuthority>
  </infoTable>
  <infoTable>
    <nameOfIssuer>ALLY FINL INC</nameOfIssuer>
    <titleOfClass>COM</titleOfClass>
    <cusip>02005N100</cusip>
    <value>105481778</value>
    <shrsOrPrnAmt><sshPrnamt>2803875</sshPrnamt><sshPrnamtType>SH</sshPrnamtType></shrsOrPrnAmt>
    <investmentDiscretion>DFND</investmentDiscretion>
    <otherManager>2,4,11</otherManager>
    <votingAuthority><Sole>2803875</Sole><Shared>0</Shared><None>0</None></votingAuthority>
  </infoTable>
  <infoTable>
    <nameOfIssuer>APPLE &amp; CO</nameOfIssuer>
    <titleOfClass>COM</titleOfClass>
    <cusip>037833100</cusip>
    <value>1,234</value>
    <shrsOrPrnAmt><sshPrnamt>10</sshPrnamt><sshPrnamtType>SH</sshPrnamtType></shrsOrPrnAmt>
    <putCall>Put</putCall>
  </infoTable>
  <infoTable>
    <nameOfIssuer>BAD ROW NO SHARES</nameOfIssuer>
    <cid>000000000</cid>
    <value>100</value>
    <shrsOrPrnAmt><sshPrnamt>0</sshPrnamt></shrsOrPrnAmt>
  </infoTable>
</informationTable>`;

const COVER_XML = `<edgarSubmission xmlns="http://www.sec.gov/edgar/thirteenffiler">
  <headerData><submissionType>13F-HR/A</submissionType></headerData>
  <formData>
    <coverPage>
      <reportCalendarOrQuarter>09-30-2026</reportCalendarOrQuarter>
      <isAmendment>true</isAmendment>
      <amendmentInfo><amendmentType>NEW HOLDINGS</amendmentType><amendmentNumber>1</amendmentNumber></amendmentInfo>
      <filingManager><name>Berkshire Hathaway Inc</name></filingManager>
      <reportType>13F HOLDINGS REPORT</reportType>
      <form13FFileNumber>028-04530</form13FFileNumber>
      <provideInfoForInstruction>N</provideInfoForInstruction>
    </coverPage>
    <summaryPage>
      <otherIncludedManagersCount>0</otherIncludedManagersCount>
      <tableEntryTotal>89</tableEntryTotal>
      <tableValueTotal>304196581325</tableValueTotal>
      <isConfidentialOmitted>false</isConfidentialOmitted>
    </summaryPage>
    <signatureBlock><name>Warren E. Buffett</name></signatureBlock>
  </formData>
</edgarSubmission>`;

const OLD_COVER_XML = `<ns:edgarSubmission xmlns:ns="http://www.sec.gov/edgar/thirteenffiler">
  <ns:formData><ns:coverPage>
    <ns:periodOfReport>12-31-2020</ns:periodOfReport>
    <ns:isAmendment>false</ns:isAmendment>
    <ns:filingManager><ns:name>Old Manager LP</ns:name></ns:filingManager>
    <ns:summaryPage><ns:tableEntryTotal>12</ns:tableEntryTotal><ns:tableValueTotal>500</ns:tableValueTotal></ns:summaryPage>
  </ns:coverPage></ns:formData>
</ns:edgarSubmission>`;

describe("13F 信息表解析", () => {
  it("解析行、实体、未换算数值，并剔除无效行", () => {
    const rows = parseInfoTableXml(INFO_XML);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ cusip: "02005N100", issuerName: "ALLY FINL INC", shares: 12561737, valueReported: 472572546, shareType: "SH", putCall: "" });
    expect(rows[2]).toMatchObject({ cusip: "037833100", issuerName: "APPLE & CO", valueReported: 1234, putCall: "PUT", shares: 10 });
  });

  it("同 (cusip, putCall) 多行合并：股数与市值相加", () => {
    const agg = aggregateHoldings(toUsdRows(parseInfoTableXml(INFO_XML), 1));
    expect(agg).toHaveLength(2);
    const ally = agg.find((h) => h.cusip === "02005N100");
    expect(ally?.shares).toBe(12561737 + 2803875);
    expect(ally?.valueUsd).toBe(472572546 + 105481778);
    // 期权与正股同 CUSIP 也算不同持仓
    expect(agg.find((h) => h.putCall === "PUT")?.cusip).toBe("037833100");
  });

  it("2023-01-03 前的 filing 以千美元计，之后以美元计", () => {
    expect(valueScaleForFiling("2022-11-14")).toBe(1000);
    expect(valueScaleForFiling("2023-02-14")).toBe(1);
    const old = aggregateHoldings(toUsdRows(parseInfoTableXml(INFO_XML), 1000));
    expect(old.find((h) => h.cusip === "037833100")?.valueUsd).toBe(1_234_000);
  });
});

describe("13F cover page 解析", () => {
  it("修正件：报告期、修正类型、管理人、合计", () => {
    const c = parseCoverPage(COVER_XML);
    expect(c).toMatchObject({
      periodOfReport: "2026-09-30",
      isAmendment: true,
      amendmentType: "NEW HOLDINGS",
      managerName: "Berkshire Hathaway Inc",
      tableEntryTotal: 89,
      tableValueTotal: 304196581325,
    });
  });

  it("兼容命名空间前缀与旧版 periodOfReport 标签", () => {
    const c = parseCoverPage(OLD_COVER_XML);
    expect(c.periodOfReport).toBe("2020-12-31");
    expect(c.isAmendment).toBe(false);
    expect(c.managerName).toBe("Old Manager LP");
    expect(c.tableEntryTotal).toBe(12);
    expect(c.tableValueTotal).toBe(500);
  });

  it("日期与季度标签", () => {
    expect(parseSecDate("09-30-2026")).toBe("2026-09-30");
    expect(parseSecDate("2026-09-30")).toBe("2026-09-30");
    expect(parseSecDate("bad")).toBeNull();
    expect(quarterLabel("2026-09-30")).toBe("2026Q3");
    expect(quarterLabel("2026-01-31")).toBe("2026Q1");
    expect(quarterLabel("2025-12-31")).toBe("2025Q4");
  });

  it("XML 实体解码", () => {
    expect(decodeXmlEntities("A &amp; B &#39;x&#x27; &lt;y&gt;")).toBe("A & B 'x' <y>");
  });

  it("单位错配判定：隐含价比 ≈1 正常、≈0.001 千美元、≈1000 美元填错", () => {
    expect(unitFactorForRatio(1.0)).toBeNull();
    expect(unitFactorForRatio(0.998)).toBeNull();
    expect(unitFactorForRatio(0.001)).toBe(1000);
    expect(unitFactorForRatio(0.0004)).toBe(1000);
    expect(unitFactorForRatio(1000)).toBe(0.001);
    expect(unitFactorForRatio(0)).toBeNull();
    expect(unitFactorForRatio(NaN)).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it("本地 CUSIP→ticker 种子表格式合法（data/cusip_tickers.csv，源自 edgartools ct.pq）", () => {
    const lines = readFileSync("data/cusip_tickers.csv", "utf8").trim().split(/\r?\n/);
    expect(lines[0]).toBe("cusip,ticker");
    const rows = lines.slice(1).map((l) => l.split(","));
    expect(rows.length).toBeGreaterThan(10000);
    const seen = new Set<string>();
    for (const [cusip, ticker, extra] of rows) {
      expect(extra).toBeUndefined();
      expect(cusip).toMatch(/^[0-9A-Z]{9}$/);
      expect(ticker).toMatch(/^[A-Z0-9][A-Z0-9./-]{0,9}$/);
      expect(seen.has(cusip as string)).toBe(false);
      seen.add(cusip as string);
    }
  });
});
