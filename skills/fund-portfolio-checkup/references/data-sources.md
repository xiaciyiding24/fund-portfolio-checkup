# 数据来源与降级路径

本技能面向**中国大陆公募基金**。数据来自东方财富/天天基金公开页面，无需 API Key。
抓取逻辑已封装在 `scripts/checkup.js build` 中；本文件解释它取什么、失败时怎么办。

## 抓取内容与来源

| 字段 | 来源 | 说明 |
|---|---|---|
| `name`、`ishb` | `https://fund.eastmoney.com/pingzhongdata/<code>.js` | 基金简称；`ishb=true` 表示货币基金 |
| `equityRatio` / `bondRatio` / `cashRatio` | 同上 `Data_assetAllocation` | 取最新一期"股票/债券/现金占净比" |
| `scaleYi` | 同上 `Data_fluctuationScale` | 最新规模（亿元） |
| `managerName`、`managerYears` | 同上 `Data_currentFundManager` | 现任经理与任职时长（"14年又70天"→ 14.19）；多经理共管时只取第一位 |
| `company` | `https://fundf10.eastmoney.com/jbgk_<code>.html` | 基金管理人，用于"同一管理人"集中度 |
| `navSeries` | 同上 `Data_ACWorthTrend`（累计净值），缺失时退回 `Data_netWorthTrend` | 默认取最近 250 个交易日；用累计净值是为了避免分红除权日产生虚假跌幅 |
| `topHoldings`（前十大重仓） | `https://fundf10.eastmoney.com/FundArchivesDatas.aspx?type=jjcc&code=<code>&topline=10` | HTML 片段，需带 `Referer: https://fundf10.eastmoney.com/ccmx_<code>.html` |
| `type`（基金类型） | `https://fundf10.eastmoney.com/jbgk_<code>.html` | "基金类型"字段映射为 equity / index / hybrid / bond / money / qdii / commodity / other |
| `fees` | 同上 | 管理费率 + 托管费率（年化） |
| `inceptionDate` | 同上 | 成立日期 |

`pingzhongdata` 是一个 JS 文件，字段以 `var KEY = <JSON>;` 形式赋值，脚本用正则定位后 `JSON.parse`。

## 常见失败与处理

| 现象 | 原因 | 处理 |
|---|---|---|
| `pingzhongdata` 404 或内容为空 | 代码不存在、已清盘、或不是公募基金 | 用 web_search 确认代码；非公募品种从计算中剔除并说明 |
| 前十大重仓为空 | 债券/货币基金本来就没有股票持仓，或季报未披露 | 正常情况，重叠与个股暴露标记为不可用 |
| 抓取超时或被限流 | 网络问题 | 稍后重试一次；仍失败则走手工输入 |
| 类型映射为 `other` | 新型基金或名称含多种关键词 | 人工判断后回填 `type` 字段 |
| 费率缺失 | 页面结构变化 | 用类别默认值（主动权益约 1.4%、指数约 0.6%、债券约 0.4%），并在报告标注 |

移动端接口（`fundmobapi.eastmoney.com`）会返回"网络繁忙"，不要使用。

## 手工输入路径（抓取不可用时）

让用户按下列字段提供，或用 web_search 逐只补齐，然后直接写 `input.json` 交给 `compute`：

```json
{
  "riskProfile": "balanced",
  "stockThemes": { "600519": "白酒", "000858": "白酒", "000568": "白酒" },
  "holdings": [
    {
      "code": "005827",
      "name": "易方达蓝筹精选混合A",
      "amount": 80000,
      "type": "hybrid",
      "equityRatio": 0.94,
      "bondRatio": 0.0,
      "cashRatio": 0.06,
      "topHoldings": [{ "code": "600519", "name": "贵州茅台", "weight": 0.0637 }],
      "scaleYi": 189.33,
      "fees": 0.014,
      "managerYears": 14,
      "theme": "白酒/消费"
    }
  ]
}
```

- `weight` 接受 0–1、0–100 或 `"6.37%"` 三种写法
- 只有 `code` + `amount` 是必需的，其余缺失时 `compute` 用类别默认值并写入 `dataGaps`
- `stockThemes` 是股票代码→主题的映射，由模型判断后回填；权益基金应尽量映射全部前十大重仓，漏映射会低估主题集中
- 基金级 `theme` 只对没有股票持仓的基金（债券、货币、商品）生效
- 不要为了让数字好看而猜数据；宁可留空让 `dataGaps` 暴露缺口

## 数据时效

- 资产配置、规模、前十大重仓来自最近一期季报/半年报，通常滞后 1–3 个月
- 净值序列是实时的
- 报告里要写明"持仓数据截止 <holdingsDate>"，让用户知道穿透分析的滞后程度

## 合规边界

本技能只做组合结构诊断，不提供具体基金推荐、买卖时点或收益预测。
使用公开页面数据仅供个人分析，不构成投资建议，也不应作为再平衡的唯一依据。
