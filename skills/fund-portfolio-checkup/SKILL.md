---
name: fund-portfolio-checkup
display_name: "基金持仓体检"
display_name_en: "Fund Portfolio Checkup"
description_zh: "对中国公募基金持仓做一次结构化体检：集中度、穿透后的股债暴露、基金间重仓重叠、主题集中、组合波动率与费率拖累，按阈值给出红黄绿诊断、评分和调仓方向。适用于用户给出基金持仓（代码或名称 + 金额/占比）、持仓截图或表格，想判断配置是否合理、风险在哪、要不要调仓时，如“基金持仓体检”“看看我的基金组合”“持仓集中度”“基金重叠”“穿透看我的持仓”“我的配置有什么问题”“基金组合诊断”“帮我检查一下基金配置”。不适用于单只基金或个股择时、收益率预测、具体产品推荐、申购赎回流程咨询。"
description_en: "A structured health check for China mutual-fund portfolios: concentration, look-through equity/bond exposure, overlapping top holdings, theme concentration, portfolio volatility and fee drag. Produces red/yellow/green diagnoses, scores and rebalancing direction using explicit thresholds. Use when the user supplies fund holdings (codes or names + amounts/weights), a holdings screenshot or table, and asks whether the allocation is sound, where the risks are, or what to adjust. Also triggers on portfolio checkup, review my fund holdings, concentration, overlap, look-through exposure. Not for single-fund or single-stock timing, return forecasting, specific product recommendations, or subscription/redemption procedures."
description: |
  对中国公募基金持仓做一次结构化体检：集中度、穿透后的股债暴露、基金间重仓重叠、主题集中、
  组合波动率与费率拖累，按阈值给出红黄绿诊断、评分和调仓方向。Use this skill when the user
  给出基金持仓（代码或名称 + 金额/占比）并想知道配置是否合理、风险在哪、要不要调仓；触发短语包括
  "基金持仓体检""看看我的基金组合""持仓集中度""基金重叠""穿透看我的持仓""我的配置有什么问题"
  "基金组合诊断""帮我检查一下基金配置""portfolio checkup""review my fund holdings"。
  用户只发来一串基金代码、一张持仓截图或表格并问"这样配行不行"时同样触发。
  不触发：单只基金或个股的买卖择时、收益率预测、具体产品推荐、基金申购赎回流程咨询。
version: 1.0.0
license: MIT
author: "Skill of Me"
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, WebFetch, WebSearch
---

# 基金持仓体检

## Inputs to collect

| 输入 | 缺省 | 说明 |
|---|---|---|
| 持仓清单 | 无（必需） | 基金代码或名称 + 金额/份额/占比；截图或表格先提取成清单，再向用户确认 |
| 风险偏好 | balanced | conservative / balanced / aggressive；用户说"稳健/平衡/进取"即可映射 |
| 货币基金 | 计入持仓 | 余额宝等按持仓处理，不单独扣减 |
| 目标或基准 | 不设 | 用户没提就只做绝对阈值诊断，不做相对基准比较 |

只有持仓清单是硬性输入。清单缺失时先问，不要凭空假设；其余参数有缺省值，拿到清单即可跑完。

## Procedure

1. 把持仓整理成 JSON 草稿 `holdings.json`，每只基金至少含 `code` 与 `amount`（或 `weight`）。
   原因：后续抓取和计算都按代码定位，金额用于算权重；先确认清单能避免抓错基金（同名 A/C 份额代码不同）。
   名称不确定对应哪个代码时用 web_search 核对，或直接向用户要代码。
2. 抓取数据并补全输入：`node <skill-root>/scripts/checkup.js build holdings.json --out input.json`
   原因：类型、资产配置、前十大重仓、规模、费率、经理年限、净值序列都是确定性抓取与解析，交给脚本可以复现，也省掉手抄网页。
   抓取失败（非公募、代码无效、网络不通）时按 `references/data-sources.md` 降级：web_search 补关键字段，或请用户手填；缺的字段留空，`compute` 会用类别默认值并在 `dataGaps` 标注。
3. 回填判断性字段 `stockThemes` 与 `theme`：读 `input.json` 里每只基金的前十大重仓，把股票代码映射到板块主题，写成顶层 `stockThemes`（如 `{"600519":"白酒","000858":"白酒"}`）；没有股票持仓的基金（债券、货币、商品）在该基金上填 `theme`。
   原因：脚本只做汇总、不做语义判断；主题集中度按持仓穿透计算，才能抓到"多只基金各持一部分白酒股"这种跨基金集中。权益基金应尽量映射全部前十大重仓，漏映射会低估集中度；标签粒度要一致，避免"白酒"和"消费"混用。
4. 计算指标与诊断：`node <skill-root>/scripts/checkup.js compute input.json > metrics.json`
   原因：集中度、穿透暴露、重叠度、波动率、费率拖累都是确定性计算，脚本结果可复现，避免心算出错。
5. 解读 flags：逐条对照 `references/metrics-and-thresholds.md`，说明触发的阈值、当前值和风险含义，红项优先；同一基金经理或同一管理人管理多只基金时要点名具体基金。
   原因：报告的价值在于解释"为什么危险"，不是复述数字；"同源"集中是持仓数据看不出来的，需要显式点出。
6. 给调仓方向：针对红黄项给出方向性建议（降哪类暴露、补哪类分散、什么条件下再平衡），不指定具体基金、代码或买卖时点。
   原因：体检是风险管理而非投顾，避免给出无依据的产品推荐。
7. 按 `references/report-template.md` 输出报告。

## Output contract

Markdown 报告，固定 8 节（标题与顺序见 `references/report-template.md`）：体检结论、持仓概览、穿透后大类暴露、集中度、重叠与个股穿透、主题集中、风险与费率、调仓方向与说明（含数据缺口与免责声明）。

评级直接用脚本的 `score` / `grade`（A/B/C/D），不要自行改分；`confidence` 为 low 时在结论里说明数据缺口的影响。

## Failure handling

- 抓取全部失败：不要编数据。告知用户哪些字段拿不到，改走 `references/data-sources.md` 的手工输入路径，只对已有字段计算，`confidence` 会降为 low。
- 代码不存在或非公募品种：剔除该只并说明，或请用户补充数据。
- 前十大重仓缺失（债券、货币基金属正常）：重叠与个股暴露标记为不可用，不要当成 0%。
- 只给代码没给金额：按等权计算，并在报告写明"等权假设，实际金额可能改变结论"。
- 持仓含股票、ETF、理财产品等非公募品种：说明本技能只覆盖公募基金，建议单独分析这些品种。

## Windows (win32) platform notes

脚本是跨平台 Node.js（需 Node >= 18），PowerShell 下给路径加引号即可，无需 bash 或额外依赖。

## Examples

Input: "我持有 005827 8万、161725 6万、110011 5万、000198 3万，帮我做一次持仓体检"

Good path: 整理 `holdings.json` → `build` 抓取 → 回填 `theme` → `compute` → 按模板输出 8 节报告，标出单只集中、主题集中、穿透个股暴露等红黄项并给出方向性建议。

Bad path: 凭记忆点评基金，或跳过脚本口算重叠度和波动率。
