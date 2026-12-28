# MacroInvest

把宏观判断落成一张目标仓位表的个人策略系统：**七个策略引擎共用一个纸面执行器**，全部作用于同一个 **10 只等权组合**（MG7 七只个股 + SPMO / VGT / QQQM 三只指数基金），支持历史回测与纸面交易，配一个网页仪表盘看「引擎们现在怎么样」，并能在组合总净值之下逐只看每只标的的持仓与盈亏。实盘下单与账户台账已移除，系统只做研究与纸面模拟。

> 个人研究项目，不是投资建议。回测与纸面收益不代表真实收益，所有参数都会持续调整。

## 它怎么运转

```
数据（FRED / yfinance / multpl / OpenNews）
        ↓
七个策略引擎（config/strategy.json 集中管理参数）
        ↓
一张目标权重表（10 只标的等权，每只 = 总股票仓位 ÷ 10）
        ↓
共享执行器（成本模型 / 最小单 / 现金计息）→ paper 纸面账本
        ↓
回测实验室 + 组合投资 + 网页仪表盘
```

### 七个引擎

| 引擎 | 规则 | 作用方式 |
|---|---|---|
| 定投 `dca` | 每周五收盘注入固定金额（UTC 周六 01:30 执行；周五休市则前补到该周最后交易日），按当期目标权重买入 | 现金流 |
| 体制 `regime` | 五信号百分位加权 → 综合分 → 三态滞回（risk-on / neutral / risk-off）决定总仓位；Sahm 规则（失业率 3 个月均值 − 前 12 个月 3 个月均值的最低值 ≥ 0.5pp）作为确认门压回风险规避档 | 仓位档位（核心） |
| 波动率目标 `volTarget` | 21 日已实现波动高于目标就按比例减仓，不杠杆（floor / ceiling 限幅） | 档位乘数 |
| 估值锚 `valuation` | CAPE 滚动百分位 → ±maxTilt 线性偏移（贵时少买，便宜时多买） | 权重倾斜 |
| 情绪 `sentiment` | 新闻净宽度（AI 标注 long/short，50 = 中性）滚动百分位 → ±maxTilt 倾斜（恐慌多买、亢奋少买） | 权重倾斜 |
| 漂移 `drift` | 个股权重偏离目标超过阈值才拉回，避免高频小单磨损 | 再平衡 |
| 财报 `earnings` | 财报日前 N 天权重乘以缩放系数，财报后若干天恢复 | 事件避险 |

体制引擎的五个信号与权重（`config/strategy.json` 可调）：流动性（联储资产负债表 13 周变化）24%、波动率（VIX 水平 70% + 1 月趋势 30%）24%、利率（10Y 收益率 13 周变化）16%、趋势（标普 500 相对 200 日均线）16%、信用（高收益利差水平 70% + 13 周变化 30%）20%。某路序列缺失时该信号退出加权，而不是记 0 分。

### 单一组合：MG7 + 三只指数基金

`config/basket.tickers` = NVDA / AAPL / MSFT / AMZN / GOOGL / META / TSLA + SPMO / VGT / QQQM，共 10 只，**同一个账户、等权**（每只目标权重 = 当期合成股票仓位 ÷ 10，其余为现金）。`basket.etf` 标出其中的三只指数基金（无财报日历 → 财报引擎天然不触发，界面标为「指数基金」）。统一投资窗口从 **2020-10-13**（10 只全部有价的首日，QQQM 上市日）起投；体制时间线仍先在完整历史上预热再切片。**不按标的拆账户、不按引擎拆策略**：七个引擎每轮同时输出、合成一张目标权重表。

### 执行与成本

- 单笔最小金额、逐笔成本（半价差 + √冲击 × ADV20）、财报窗口成本倍数都在 `execution` 里配置；
- 现金按 3 个月美债收益率（DGS3MO）日频计息，纸面与基准腿同待遇；
- 执行器只保留 `paper` 纸面账本（`--mode` 仅用于本地临时试跑，如 `dry` 分区；实盘部署 / 影子账本 / 券商台账均已移除）。

### 回测实验室

回测脚本输出并落库：净值曲线与评分带、五信号分解、月度收益、滚动夏普、bootstrap 置信区间、前瞻分布扇图，以及消融对照（ablation）。参数敏感性网格与 walk-forward 样本外验证由单独的 `npm run sweep` 生成（CI 不跑，需在 `npm run backtest` 后手动执行；页面缺产物时显示为空而不造数）。

网页端 `/backtest` 只展示**这一个组合**的组合层研究：策略（七引擎全开）vs 买入持有 vs 60/40 三腿对照、逐层引擎消融、置信区间、参数敏感性、体制与信号时间线、参数清单。

口径要点：
- **TWR / XIRR**：净值曲线含每周定投入金，收益指标一律用时间加权（TWR）剔除入金影响，另给资金加权（XIRR）；各腿（策略 / 买入持有 / 60/40）收到完全相同的现金流；
- **无前视**：T 日收盘算出的信号在 T+1 收盘成交；CAPE 月度读数右移到次月 1 日才可用；
- **成本**：逐笔计费（半价差 + √冲击 × ADV20），现金按 DGS3MO 计息，各腿同待遇。

已知模型假设：估值锚（CAPE）与情绪（新闻净宽度）用的是标普 500 广谱口径，套用在这个 10 只篮子上属于跨标的迁移假设，不是篮子自身的估值/情绪读数。

### 组合投资（`/strategies`、`/trades`、`/ticker/{asset}`）

`npm run backtest` 的最新一次整体回测（`variant = full`，七引擎全开）就是「组合投资」的全部数据源：

- **一个账户**：组合期末净值、累计收益 TWR、资金加权 XIRR、最大回撤、夏普、成交笔数与成本 / 换手都按整个 10 只组合计；净值曲线叠加「累计投入」线（初始金 + 每周五 $50）；
- **逐标的盈亏**：引擎把每只标的的买卖现金流记账成 `positions` 产物（`run_artifacts.kind = 'positions'`）——现价、股数、持仓市值、权重、累计投入、累计卖出、累计盈亏（= 市值 + 累计卖出 − 累计买入，均扣成本）、收益率（= 盈亏 ÷ 累计投入）、成交笔数，末尾附现金行与组合合计行；
- **七引擎并行**：`/strategies` 展示七条规则与当前参数（定投 / 体制 / 波动率目标 / 估值锚 / 情绪 / 漂移 / 财报），不拆标的、不拆引擎；
- **`/trades`**：最新 run 的全部成交（约 2,700 笔），每笔标注全部触发引擎，引擎归因按触发次数统计，支持标的 / 引擎筛选、排序与 CSV 导出；
- **`/ticker/{asset}`**：10 只标的各自的 K 线 + 体制色带 + 该标的全部买卖点与逐日持仓，以及组合内位置（权重、累计投入、累计盈亏与收益率）；
- **宏观预热**：体制时间线需要 822 个交易日预热，FRED 的 SP500 仅覆盖近 10 年，因此补了 2014–2016 的 `^GSPC` 日线到 `data/macro/sp500_hist.csv`（`node scripts/sync-sp500-history.mjs` 可重抓）。

## 数据来源

| 来源 | 用途 | 同步脚本 |
|---|---|---|
| FRED | 联储资产负债表（WALCL）、VIX（VIXCLS）、10Y（DGS10）、标普 500、高收益利差（BAMLH0A0HYM2）等 | `src/data/fred.ts`（合并 `data/macro/sp500_hist.csv` 做预热） |
| yfinance | 10 只组合标的（7 只个股 + 3 只指数基金）的价格与成交量、个股财报日 | `scripts/sync-prices.py`（标的清单读 `config/strategy.json`） |
| Yahoo ^GSPC | 2014–2016 标普 500 日线，补足宏观体制预热 | `scripts/sync-sp500-history.mjs` |
| multpl.com | CAPE | `scripts/sync-valuation.py` |
| OpenNews | 新闻情绪净宽度 | `scripts/sync-news.py` |
| SEC EDGAR Form 13F | 精选 38 位管理人的季度持仓（`gurus` / `guru_filings` / `guru_holdings` / `cusip_map`） | `scripts/sync-holdings.ts`（`npm run sync-holdings`，CUSIP→ticker 走 OpenFIGI 缓存） |

GitHub Actions 定时跑数据同步（`sync-data.yml`）、大师持仓季度同步（`sync-holdings.yml`）与执行器（`run-agent.yml`）。

### 大师持仓（`/gurus`）

- **数据源**：SEC EDGAR Form 13F 官方一手披露（`13F-HR` / `13F-HR/A`），名单在 `config/gurus.json`（价值 / 成长 / 宏观 / 量化 / 行动派共 38 位，含伯克希尔、桥水、文艺复兴、虎环球、潘兴广场等）；`ciks` 支持多位申报主体合并（如 Pershing Square 2026 年起由 Pershing Square Inc. 申报）。
- **同步**：`npm run sync-holdings`（默认每个管理人近 12 个季度）：submissions API → 每份 filing 的 `index.json` + cover page + 信息表 XML；原始文件缓存在 `.cache/sec/`（不入库）。估值字段按 filing 日期折算美元（2023-01-03 前为千美元）；修正件 `RESTATEMENT` 整表替换、`NEW HOLDINGS` 追加；同 `(CUSIP, putCall)` 多行合并；与 cover page 的 `tableValueTotal` 交叉核对。收尾三步：① 单位校正——2023 年后仍有个别管理人沿用千美元申报（如 Baupost、Duquesne 整季差 1000 倍），按同季其他管理人同一 CUSIP 的隐含价（市值 ÷ 股数）中位数判定，整期缩放并记 `value_unit_factor` 审计；② 派生指标（前十大集中度 / 季度换手 / 市值环比）写回 `guru_filings`，读侧不再跨全史重算；③ CUSIP→ticker：先查随仓库的本地种子表 `data/cusip_tickers.csv`（13,000 条，取自 [edgartools](https://github.com/dgunning/edgartools) 打包的 `ct.pq`，MIT，只补空缺），再用 OpenFIGI 补剩余（`--map-budget` 限量，按累计市值从高到低，结果写入 `cusip_map`，`source` 列记录来源 `edgartools` / `openfigi`；`OPENFIGI_API_KEY` 可提速；`--map-only --map-budget=0` 只应用种子表不联网）。
- **页面**：`/gurus` 列表（组合市值、前十大集中度、季度换手、市值环比、第一大重仓 + 大师共识 Top 12）+ `/gurus/[slug]` 详情（最新季度 vs 上季的持仓明细：新进 / 加仓 / 减仓 / 清仓，按权重与市值排序；近 8 季季度轨迹）；中英文双语路由 `zh` / `en`。
- **口径**：13F 季度结束后 45 天披露、仅 13(f) 证券多头（含期权 put/call）、不含空头与现金、管理人自报；季度换手 = 0.5 × Σ|本季权重 − 上季权重（按本季价重估）|，剔除价格漂移。仅作研究参考，不构成投资建议。

## 目录结构

```
config/          strategy.json（策略参数 · basket 10 只 · backtest.startDate = 2020-10-13）· gurus.json（13F 大师名单）
data/            prices / macro（含 sp500_hist.csv 预热）/ backtest（消融等摘要）/ cusip_tickers.csv（CUSIP→ticker 种子表）
src/
  strategy/      regime.ts · overlays.ts · drivers.ts
  backtest/      engine.ts（含逐标的现金流记账 PositionStat）· metrics.ts · context.ts · resample.ts
  holdings/      parse.ts（13F 信息表 / cover page 解析与聚合，纯函数）
  exec/          executor.ts（纸面执行器）
  data/          fred.ts · stats.ts · schedule.ts
  db/            Postgres 连接、建表（含 gurus / guru_filings / guru_holdings / cusip_map）与 guru.ts 写库助手
scripts/         backtest · sweep · sync-holdings.ts · import-csv · sync-*.py · sync-sp500-history.mjs
web/             Astro 网页仪表盘（仪表盘 / 引擎 / 组合投资 / 大师持仓 / 回测 / 交易 / 标的）
tests/           vitest 单测
```

## 快速开始

要求 Node ≥ 22，一个 Postgres 数据库。

```bash
npm install
cp .env.example .env        # 填 DATABASE_URL，其余可选（告警 webhook / OpenNews token）

npm run typecheck
npm test

npm run backtest            # 组合回测并写入结果（run #N，含 positions 逐标的盈亏）
npm run sync-holdings       # 大师持仓：抓取 SEC 13F 并入库（--quarters=12 --only=slug --map-budget=600 --map-only --no-map --dry-run）
npm run agent:dry           # 纸面执行器空跑一轮
npm run sweep               # 参数扫描
npm run web:build           # 构建静态站点（读取数据库最新结果）
npm run dev                 # 启动 web 仪表盘
```

网页端也可以单独跑：`cd web && npm install && npm run dev`（默认 4321 端口）。

> 开发服务器排障：如果页面文字正常但图表全部空白，打开控制台若看到 `TypeError: jsxDEV is not a function`，是长时间运行的 `astro dev` 留下了过期的 Vite 依赖缓存。停掉 dev 进程，删除 `web/node_modules/.vite` 后重新 `npm run dev` 即可（`npm run web:build` 的产物不受影响）。

## 边界

- 这是给自己用的研究与纸面模拟系统，不是给别人的信号服务，也不构成任何投资建议；系统不含实盘下单与真实账户台账（相关页面、配置与脚本均已移除）；
- 参数与标的篮子只是当前的一组选择，不是最优解；回测存在过拟合风险，walk-forward 与消融对照就是为了约束这一点。
