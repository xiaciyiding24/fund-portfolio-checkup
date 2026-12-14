# 基金持仓体检（fund-portfolio-checkup）

<a id="top"></a>

![封面：基金持仓 结构体检 — Fund Portfolio Checkup](assets/cover.png)

> **中文** · 集中度、穿透后股债暴露、基金间重仓重叠、主题集中、波动率与费率拖累，一次看全。
>
> **English** · Structured health check for China mutual-fund portfolios: concentration, look-through exposures, holdings overlap, theme concentration, volatility and fee drag — with red/yellow/green diagnoses and directional rebalancing advice.

**中文** · [English](#english)

---

<!-- quickstart:start -->
## ⚡ 30 秒上手

1. **让 Agent 自己装（推荐）**：把本仓库链接发给支持 `SKILL.md` 的 Agent（Claude Code / Codex / WorkBuddy 等），然后说：

   > 帮我安装这个 Skill：https://github.com/xiaciyiding24/fund-portfolio-checkup。阅读 SKILL.md 后，用 fund-portfolio-checkup 给我这只基金组合做一次持仓体检。

2. **或者手动加载**：`git clone https://github.com/xiaciyiding24/fund-portfolio-checkup.git`，把 `skills/fund-portfolio-checkup/` 目录放入你的 Agent Skills 目录。

**环境**：Node.js ≥ 18 · 无需 npm install · [English quick start ↓](#english) · [回到顶部 ↑](#top)
<!-- quickstart:end -->

---
一个面向**中国大陆公募基金**的 Agent Skill：给它一份持仓（基金代码 + 金额），它会做一次结构化"体检"——
集中度、穿透后的股债暴露、基金间重仓重叠、跨基金主题集中、组合波动率与费率拖累，
按阈值给出红黄绿诊断、评分和方向性调仓建议。

> 本项目只做组合结构诊断，不提供具体基金推荐、买卖时点或收益预测，不构成投资建议。

## 目录结构

```
skills/fund-portfolio-checkup/
├── SKILL.md                              # 技能主文件：触发条件 + 执行流程 + 输出契约
├── references/
│   ├── metrics-and-thresholds.md         # 指标公式、阈值表、边界情况
│   ├── data-sources.md                   # 数据来源、字段映射、降级路径
│   └── report-template.md                # 8 节报告模板
└── scripts/
    └── checkup.js                        # 确定性计算 + 数据抓取（Node.js，无第三方依赖）
examples/
└── holdings.sample.json                  # 示例持仓草稿
```

## 安装

把 `skills/fund-portfolio-checkup/` 整个目录复制到你的 Agent 技能目录：

- MiniMax Code：`~/.minimax/skills/fund-portfolio-checkup/`（Windows：`%USERPROFILE%\.minimax\skills\fund-portfolio-checkup\`）
- 其他支持 `SKILL.md` 的 Agent：放到对应的 skills 目录即可，目录名需与 frontmatter 的 `name` 一致

需要 Node.js >= 18（脚本用内置 `fetch`），无需 `npm install`。

## 使用

在对话里直接说，例如：

> 我持有 005827 8万、161725 6万、110011 5万、000198 3万，帮我做一次持仓体检

技能会依次：整理持仓草稿 → 抓取基金数据 → 回填主题标签 → 计算指标 → 输出 8 节体检报告。

也可以直接跑脚本：

```bash
# 1) 抓取数据，补全成完整输入
node skills/fund-portfolio-checkup/scripts/checkup.js build examples/holdings.sample.json --out input.json

# 2) 计算指标与诊断（主题标签由模型回填后再算）
node skills/fund-portfolio-checkup/scripts/checkup.js compute input.json
```

## 数据来源

东方财富 / 天天基金公开页面（基金档案、资产配置、前十大重仓、净值序列、规模、费率），无需 API Key。
持仓类数据来自最近一期定期报告，存在 1–3 个月滞后；净值序列是实时的。详见 `references/data-sources.md`。

## 设计要点

- **确定性计算下沉到脚本**：权重、HHI、穿透暴露、重叠度、波动率、费率都由 `checkup.js` 计算，结果可复现
- **判断性工作留给模型**：主题标签、风险解释、调仓方向由模型完成，脚本不做语义判断
- **数据缺口显式暴露**：缺失字段用类别默认值时会写进 `dataGaps`，报告必须披露，不靠猜数补齐
- **指标口径写清楚**：前十大重仓只能覆盖部分持仓，所以重叠度、个股暴露、主题占比都是**下限**

---

## English

**Fund portfolio checkup for mainland China mutual funds.** Give it a portfolio (fund codes or names + amounts/weights) and it runs a structured check-up: concentration, look-through equity/bond exposure, overlapping top holdings across funds, theme concentration, portfolio volatility and fee drag. It returns red/yellow/green diagnoses against explicit thresholds, a score and directional rebalancing guidance.

This is a portfolio-structure diagnostic tool only — it does not recommend specific funds, time the market, forecast returns or provide investment advice.

### Install

Copy the `skills/fund-portfolio-checkup/` directory into your agent's skills directory; the directory name must match the frontmatter `name`. For MiniMax Code: `~/.minimax/skills/fund-portfolio-checkup/` (Windows: `%USERPROFILE%\.minimax\skills\fund-portfolio-checkup\`). Other agents supporting SKILL.md can load it from their own skills directory. Requires Node.js >= 18 (the script uses built-in fetch); no `npm install` is needed.

### Usage

Tell the agent, for example: “I hold 005827 (¥80k), 161725 (¥60k), 110011 (¥50k), 000198 (¥30k) — run a portfolio checkup.” The skill builds a holdings draft → fetches fund data → fills theme tags → computes metrics → outputs an 8-section checkup report.

Or run the script directly:

```bash
# 1) Fetch data and complete the input
node skills/fund-portfolio-checkup/scripts/checkup.js build examples/holdings.sample.json --out input.json

# 2) Compute metrics and diagnostics (after the model fills theme tags)
node skills/fund-portfolio-checkup/scripts/checkup.js compute input.json
```

### Data sources and design

Eastmoney / Tiantian Fund public pages (fund profile, asset allocation, top-ten holdings, NAV history, size, fees) — no API key. Holdings data comes from the latest periodic report and may lag 1–3 months; NAV history is current. See `references/data-sources.md` for details.

- **Deterministic calculations live in the script:** weights, HHI, look-through exposure, overlap, volatility and fees are computed by `checkup.js`; results are reproducible.
- **Judgment stays with the model:** theme tags, risk explanations and rebalancing direction are authored by the model; the script does not make semantic judgments.
- **Data gaps are explicit:** missing fields filled with category defaults are recorded in `dataGaps` and disclosed in the report.
- **Metrics state their scope:** top-ten holdings cover only part of a fund, so overlap, single-stock exposure and theme share are **lower bounds**.

<p align="right"><sub><a href="#top">↑ 中文 / Back to top</a></sub></p>
