#!/usr/bin/env node
// 基金持仓体检（fund-portfolio-checkup）
// 两个子命令：
//   build   读取只含代码/金额的持仓草稿，抓取东方财富/天天基金数据，补全成完整输入
//   compute 读取完整输入，计算集中度、穿透暴露、重叠度、风险、费率拖累，并按阈值出诊断
// 只用 Node.js 内置模块；需要 Node >= 18（全局 fetch）。无第三方依赖。

import { readFileSync, writeFileSync } from 'node:fs';

const HELP = `基金持仓体检脚本

用法:
  node scripts/checkup.js build <holdings.json> [--out input.json] [--nav 250]
  node scripts/checkup.js compute <input.json>
  node scripts/checkup.js --help

build   holdings.json 只需包含 code + amount（或 weight）。脚本按基金代码抓取
        类型、资产配置、前十大重仓、规模、费率、经理年限、净值序列，写出完整输入。
        抓取失败的字段留空，compute 会用类别默认值并在 dataGaps 中标注。

compute 读取完整输入，输出 JSON 指标 + 红黄绿诊断 + 评分。阈值见
        references/metrics-and-thresholds.md（脚本内常量与该文件保持一致）。

输入 JSON 结构（build 与 compute 共用）:
{
  "riskProfile": "balanced",          // conservative | balanced | aggressive，默认 balanced
  "stockThemes": { "600519": "白酒" }, // 股票代码 -> 板块主题，由模型回填；用于穿透后的主题集中度
  "holdings": [
    {
      "code": "005827",
      "name": "易方达蓝筹精选混合A",   // 可省略，build 会补
      "amount": 80000,               // 金额（元）；或给 weight（0-1 或 0-100）；都不给则等权
      "type": "hybrid",              // equity | index | hybrid | bond | money | qdii | commodity | other
      "equityRatio": 0.94,           // 股票占净值比 0-1
      "bondRatio": 0.0,
      "cashRatio": 0.06,
      "topHoldings": [ { "code": "600519", "name": "贵州茅台", "weight": 0.0637 } ],
      "scaleYi": 189.33,             // 最新规模（亿元）
      "fees": 0.014,                 // 管理费 + 托管费（年化，0-1）
      "managerYears": 14,
      "theme": "纯债",                // 仅对无股票持仓的基金生效
      "navSeries": [ { "d": "2025-12-03", "v": 1.3787 } ]   // 可选，净值升序
    }
  ]
}`;

// ---------------------------------------------------------------- 阈值常量
// 与 references/metrics-and-thresholds.md 保持一致；改阈值时两处一起改。
const TH = {
  singleFund: { red: 0.3, yellow: 0.2 },
  hhi: { red: 0.25, yellow: 0.15 },
  managerGroup: { red: 0.4, yellow: 0.25 },
  companyGroup: { red: 0.6, yellow: 0.4 },
  equityBand: {
    conservative: [0.2, 0.4],
    balanced: [0.4, 0.65],
    aggressive: [0.65, 0.9],
  },
  equityDeviation: { red: 0.15, yellow: 0.08 },
  theme: { red: 0.4, yellow: 0.25 },
  themeMinCoverage: 0.25,
  singleStock: { red: 0.1, yellow: 0.06 },
  overlap: { red: 0.3, yellow: 0.15 },
  overlapMinCoverage: 0.3,
  miniFund: { red: 0.5, yellow: 2 }, // 亿元
  feeDrag: { red: 0.015, yellow: 0.01 },
  managerYears: { yellow: 1 },
  portfolioVol: { red: 0.24, yellow: 0.18 },
  cashDrag: { yellow: 0.3 },
};

// 缺失字段的类别默认值（会在 dataGaps 里标注为 assumed）
const CLASS_DEFAULT = {
  equity: { equityRatio: 0.9, bondRatio: 0.05, cashRatio: 0.05, fees: 0.014, vol: 0.22 },
  index: { equityRatio: 0.92, bondRatio: 0.03, cashRatio: 0.05, fees: 0.006, vol: 0.2 },
  hybrid: { equityRatio: 0.7, bondRatio: 0.2, cashRatio: 0.1, fees: 0.014, vol: 0.16 },
  bond: { equityRatio: 0.05, bondRatio: 0.9, cashRatio: 0.05, fees: 0.004, vol: 0.04 },
  money: { equityRatio: 0, bondRatio: 0, cashRatio: 1, fees: 0.002, vol: 0.002 },
  qdii: { equityRatio: 0.85, bondRatio: 0.05, cashRatio: 0.1, fees: 0.0175, vol: 0.18 },
  commodity: { equityRatio: 0, bondRatio: 0, cashRatio: 0.1, fees: 0.01, vol: 0.15 },
  other: { equityRatio: 0.5, bondRatio: 0.3, cashRatio: 0.2, fees: 0.01, vol: 0.15 },
};
const SAME_CLASS_CORR = 0.8;
const CROSS_CLASS_CORR = 0.2;
const TRADING_DAYS = 252;
const MIN_ALIGNED_POINTS = 60;

// ---------------------------------------------------------------- 小工具
const round = (x, n = 4) => (Number.isFinite(x) ? Number(x.toFixed(n)) : null);
const pct = (x, n = 2) => (Number.isFinite(x) ? `${(x * 100).toFixed(n)}%` : 'n/a');
const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[,%\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const frac = (v) => {
  // 接受 0-1、0-100（百分数）、"6.37%" 三种写法
  if (typeof v === 'string' && v.includes('%')) return num(v) / 100;
  const n = num(v);
  if (n === null) return null;
  return n > 1 ? n / 100 : n;
};
const stripTags = (s) =>
  s
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .trim();
const level = (value, th) => {
  if (!Number.isFinite(value)) return null;
  if (value > th.red) return 'red';
  if (value > th.yellow) return 'yellow';
  return 'green';
};
const levelBelow = (value, th) => {
  if (!Number.isFinite(value)) return null;
  if (value < th.red) return 'red';
  if (value < th.yellow) return 'yellow';
  return 'green';
};
const defaultClass = (type) => CLASS_DEFAULT[type] || CLASS_DEFAULT.other;

// ---------------------------------------------------------------- 抓取
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

async function getText(url, headers = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, ...headers },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// pingzhongdata 是一个 JS 文件，用 `var KEY = <JSON>;` 赋值。逐个取出并 JSON.parse。
function extractVar(src, name) {
  const start = src.indexOf(`var ${name}`);
  if (start === -1) return null;
  const eq = src.indexOf('=', start);
  const rest = src.slice(eq + 1);
  const m = rest.match(/;(?=\s*(?:\/\*|var\s|$))/);
  const raw = (m ? rest.slice(0, m.index) : rest).trim();
  try {
    return JSON.parse(raw);
  } catch {
    return raw.replace(/^["']|["']$/g, '');
  }
}

// 东方财富的"基金类型"形如 "混合型-偏股""指数型-股票""QDII-混合偏股"。
// 归类只影响缺失字段的默认值和报告里的粗分类；原始标签保留在 fundTypeRaw 里，报告应展示原始标签。
// 顺序按投资范围的具体程度排：货币 > 商品 > 指数 > 债券 > 混合 > QDII > 股票，
// 这样 "QDII-混合偏股" 归为 hybrid（境内混合 mandate + QDII 额度），而不是 qdii。
function mapFundType(raw) {
  if (!raw) return 'other';
  const t = String(raw);
  if (/货币|理财/.test(t)) return 'money';
  if (/黄金|白银|商品|原油|豆粕/.test(t)) return 'commodity';
  if (/指数|ETF|联接/.test(t)) return 'index';
  if (/债券|纯债|利率债|信用债|短债|中短债/.test(t)) return 'bond';
  if (/混合|偏股|偏债|灵活配置|平衡/.test(t)) return 'hybrid';
  if (/QDII|全球|海外|纳斯达克|标普|恒生|美股/i.test(t)) return 'qdii';
  if (/股票/.test(t)) return 'equity';
  return 'other';
}

function parseWorkYears(workTime) {
  if (!workTime) return null;
  const y = /(\d+)\s*年/.exec(workTime);
  const d = /(\d+)\s*天/.exec(workTime);
  if (!y && !d) return null;
  return round((y ? Number(y[1]) : 0) + (d ? Number(d[1]) / 365 : 0), 2);
}

function parseHoldingsTable(text) {
  // FundArchivesDatas.aspx 返回 var apidata={content:"<html 片段>",...}
  let html = text;
  const s = text.indexOf('content:"');
  if (s !== -1) {
    const e1 = text.indexOf('",arryear', s);
    const e2 = text.lastIndexOf('"}');
    const e = e1 !== -1 ? e1 : e2;
    if (e > s) html = text.slice(s + 9, e);
  }
  // 截止日期在 <table> 之前的 <h4> 标签里，所以对整段 HTML 匹配
  const dateMatch = html.match(/截止至：\s*<font[^>]*>([\d-]+)<\/font>/);
  const tableMatch = html.match(/<table[\s\S]*?<\/table>/);
  if (!tableMatch) return { holdings: [], date: dateMatch ? dateMatch[1] : null };
  const table = tableMatch[0];
  const holdings = [];
  for (const row of table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
    const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => stripTags(c[1]));
    if (cells.length < 7) continue;
    const weight = frac(cells[6]);
    if (weight === null) continue;
    holdings.push({ code: cells[1], name: cells[2], weight: round(weight, 6) });
  }
  return { holdings, date: dateMatch ? dateMatch[1] : null };
}

async function fetchFund(code, navCount) {
  const out = { code, fetchErrors: [] };
  const step = async (label, fn) => {
    try {
      await fn();
    } catch (e) {
      out.fetchErrors.push(`${label}: ${e.message}`);
    }
  };

  await step('pingzhongdata', async () => {
    const src = await getText(`https://fund.eastmoney.com/pingzhongdata/${code}.js`);
    out.name = extractVar(src, 'fS_name') || undefined;
    out.isMoneyFund = extractVar(src, 'ishb') === true;

    const alloc = extractVar(src, 'Data_assetAllocation');
    if (alloc?.series) {
      const pick = (name) => {
        const s = alloc.series.find((x) => x.name === name);
        const arr = s?.data;
        return Array.isArray(arr) && arr.length ? frac(arr[arr.length - 1]) : null;
      };
      out.equityRatio = pick('股票占净比');
      out.bondRatio = pick('债券占净比');
      out.cashRatio = pick('现金占净比');
    }

    const scale = extractVar(src, 'Data_fluctuationScale');
    if (scale?.series?.length) out.scaleYi = num(scale.series[scale.series.length - 1].y);

    const mgr = extractVar(src, 'Data_currentFundManager');
    if (Array.isArray(mgr) && mgr.length) {
      out.managerName = mgr[0].name;
      out.managerYears = parseWorkYears(mgr[0].workTime);
    }

    // 优先用累计净值（Data_ACWorthTrend）：单位净值在分红除权日会产生虚假跌幅，会高估波动率与回撤
    const acw = extractVar(src, 'Data_ACWorthTrend');
    const nav = extractVar(src, 'Data_netWorthTrend');
    const toSeries = (arr, getTs, getVal) =>
      arr.slice(-navCount).map((p) => ({ d: new Date(getTs(p)).toISOString().slice(0, 10), v: Number(getVal(p)) }));
    if (!out.isMoneyFund) {
      if (Array.isArray(acw) && acw.length > MIN_ALIGNED_POINTS) {
        out.navSeries = toSeries(acw, (p) => p[0], (p) => p[1]);
      } else if (Array.isArray(nav) && nav.length > MIN_ALIGNED_POINTS) {
        out.navSeries = toSeries(nav, (p) => p.x, (p) => p.y);
      }
    }
  });

  await step('topHoldings', async () => {
    const text = await getText(
      `https://fundf10.eastmoney.com/FundArchivesDatas.aspx?type=jjcc&code=${code}&topline=10&year=&month=`,
      { Referer: `https://fundf10.eastmoney.com/ccmx_${code}.html` },
    );
    const { holdings, date } = parseHoldingsTable(text);
    out.topHoldings = holdings;
    out.holdingsDate = date;
  });

  await step('profile', async () => {
    const html = await getText(`https://fundf10.eastmoney.com/jbgk_${code}.html`);
    const plain = html
      .replace(/<script[\s\S]*?<\/script>/g, ' ')
      .replace(/<style[\s\S]*?<\/style>/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ');
    const typeRaw = /基金类型\s+([^\s]+)/.exec(plain);
    const company = /基金管理人\s+([^\s]+)/.exec(plain);
    const mgmt = /管理费率\s+([\d.]+)%/.exec(plain);
    const cust = /托管费率\s+([\d.]+)%/.exec(plain);
    const scale = /净资产规模\s+([\d.]+)亿元/.exec(plain);
    const inception = /成立日期\/规模\s+(\d{4})年(\d{2})月(\d{2})日/.exec(plain);
    if (typeRaw) {
      out.fundTypeRaw = typeRaw[1];
      out.type = mapFundType(typeRaw[1]);
    }
    if (company) out.company = company[1];
    if (mgmt || cust) {
      out.fees = round((Number(mgmt?.[1] || 0) + Number(cust?.[1] || 0)) / 100, 6);
    }
    if (scale && out.scaleYi === undefined) out.scaleYi = num(scale[1]);
    if (inception) out.inceptionDate = `${inception[1]}-${inception[2]}-${inception[3]}`;
  });

  return out;
}

// ---------------------------------------------------------------- build
async function build(inputPath, outPath, navCount) {
  const draft = JSON.parse(readFileSync(inputPath, 'utf-8'));
  const holdings = Array.isArray(draft.holdings) ? draft.holdings : [];
  if (!holdings.length) throw new Error('holdings 为空，至少需要一只基金');

  const funds = [];
  for (const h of holdings) {
    if (!h.code) {
      funds.push({ ...h, fetchErrors: ['缺少 code，无法抓取'] });
      continue;
    }
    const data = await fetchFund(String(h.code).trim(), navCount);
    const merged = { ...data, ...h }; // 用户手填字段优先于抓取结果
    merged.code = String(h.code).trim();
    if (merged.name === undefined) delete merged.name;
    funds.push(merged);
    process.stderr.write(`fetched ${merged.code} ${merged.name || ''} ${merged.fetchErrors.length ? `(errors: ${merged.fetchErrors.join('; ')})` : ''}\n`);
  }

  const result = { riskProfile: draft.riskProfile || 'balanced', holdings: funds };
  const json = JSON.stringify(result, null, 2);
  if (outPath) {
    writeFileSync(outPath, json, 'utf-8');
    process.stderr.write(`written ${outPath}\n`);
  } else {
    process.stdout.write(json + '\n');
  }
}

// ---------------------------------------------------------------- compute
function normalizeHoldings(raw) {
  const merged = new Map();
  for (const h of raw) {
    const key = String(h.code || h.name || '').trim();
    if (!key) continue;
    const prev = merged.get(key);
    if (prev) {
      prev.amount = num(prev.amount) + num(h.amount) || null;
      prev.weight = num(prev.weight) + num(h.weight) || null;
    } else {
      merged.set(key, { ...h });
    }
  }
  const list = [...merged.values()];
  const amounts = list.map((h) => num(h.amount));
  const weights = list.map((h) => frac(h.weight));
  const totalAmount = amounts.every((a) => a !== null) ? amounts.reduce((a, b) => a + b, 0) : null;

  let w;
  let weightSource;
  if (totalAmount && totalAmount > 0) {
    w = amounts.map((a) => a / totalAmount);
    weightSource = 'amount';
  } else if (weights.every((x) => x !== null) && weights.reduce((a, b) => a + b, 0) > 0) {
    const sum = weights.reduce((a, b) => a + b, 0);
    w = weights.map((x) => x / sum);
    weightSource = 'weight';
  } else {
    w = list.map(() => 1 / list.length);
    weightSource = 'equal';
  }
  return { list, w, totalAmount, weightSource };
}

function dailyReturns(series) {
  const rets = new Map();
  for (let i = 1; i < series.length; i++) {
    const prev = series[i - 1].v;
    const cur = series[i].v;
    if (prev > 0 && cur > 0) rets.set(series[i].d, cur / prev - 1);
  }
  return rets;
}

function stdev(arr) {
  if (arr.length < 2) return null;
  const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
  const v = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(v);
}

function pearson(a, b) {
  const n = a.length;
  if (n < 3) return null;
  const ma = a.reduce((x, y) => x + y, 0) / n;
  const mb = b.reduce((x, y) => x + y, 0) / n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    sab += (a[i] - ma) * (b[i] - mb);
    saa += (a[i] - ma) ** 2;
    sbb += (b[i] - mb) ** 2;
  }
  if (saa === 0 || sbb === 0) return null;
  return sab / Math.sqrt(saa * sbb);
}

function compute(input) {
  const riskProfile = ['conservative', 'balanced', 'aggressive'].includes(input.riskProfile)
    ? input.riskProfile
    : 'balanced';
  const { list, w, totalAmount, weightSource } = normalizeHoldings(input.holdings || []);
  if (!list.length) throw new Error('holdings 为空');

  const dataGaps = [];
  const funds = list.map((h, i) => {
    const type = h.type && CLASS_DEFAULT[h.type] ? h.type : 'other';
    const def = defaultClass(type);
    const assumed = [];
    const pickRatio = (key) => {
      const v = frac(h[key]);
      if (v !== null) return v;
      // 货币基金按现金等价物处理（不持有权益），默认值不算数据缺口
      if (type !== 'money') assumed.push(key);
      return def[key];
    };
    const equityRatio = pickRatio('equityRatio');
    const bondRatio = pickRatio('bondRatio');
    const cashRatio = pickRatio('cashRatio');
    const fees = h.fees === undefined || h.fees === null ? ((assumed.push('fees'), def.fees)) : frac(h.fees);
    const topHoldings = Array.isArray(h.topHoldings)
      ? h.topHoldings
          .map((s) => ({ code: String(s.code || s.name), name: s.name || String(s.code), weight: frac(s.weight) }))
          .filter((s) => s.weight !== null)
      : [];
    if (!topHoldings.length && ['equity', 'index', 'hybrid', 'qdii'].includes(type)) {
      assumed.push('topHoldings');
    }
    if (assumed.length) {
      dataGaps.push({ code: h.code, name: h.name, assumed, reason: h.fetchErrors?.join('; ') || '输入未提供' });
    }
    return {
      code: h.code,
      name: h.name || null,
      type,
      fundTypeRaw: h.fundTypeRaw || null,
      weight: w[i],
      amount: num(h.amount),
      equityRatio,
      bondRatio,
      cashRatio,
      fees,
      scaleYi: num(h.scaleYi),
      managerYears: num(h.managerYears),
      managerName: h.managerName || null,
      company: h.company || null,
      theme: h.theme || null,
      topHoldings,
      topHoldingsCoverage: topHoldings.reduce((a, s) => a + s.weight, 0),
      navSeries: Array.isArray(h.navSeries) ? h.navSeries : null,
      volatility: frac(h.volatility),
      maxDrawdown: frac(h.maxDrawdown),
    };
  });

  // ---- 集中度
  const sorted = [...funds].sort((a, b) => b.weight - a.weight);
  const hhi = funds.reduce((a, f) => a + f.weight ** 2, 0);
  const concentration = {
    top1: round(sorted[0].weight),
    top1Name: sorted[0].name || sorted[0].code,
    top3: round(sorted.slice(0, 3).reduce((a, f) => a + f.weight, 0)),
    hhi: round(hhi),
    effectiveN: round(1 / hhi, 2),
  };

  // ---- 管理人与基金经理集中
  // 持仓数据看不出的"同源"集中：两只基金重仓股不同，但由同一位经理或同一家公司管理，
  // 投研框架与风控是共用的。只在组内基金数 ≥ 2 时诊断，避免与单只集中度重复计分。
  const groupBy = (key) => {
    const m = new Map();
    for (const f of funds) {
      const k = f[key];
      if (!k) continue;
      const cur = m.get(k) || { name: k, exposure: 0, funds: [] };
      cur.exposure += f.weight;
      cur.funds.push(f.name || f.code);
      m.set(k, cur);
    }
    return [...m.values()]
      .map((g) => ({ name: g.name, exposure: round(g.exposure), funds: g.funds }))
      .sort((a, b) => b.exposure - a.exposure);
  };
  const managerExposure = groupBy('managerName');
  const companyExposure = groupBy('company');

  // ---- 穿透后的大类暴露
  const assetExposure = {
    equity: round(funds.reduce((a, f) => a + f.weight * f.equityRatio, 0)),
    bond: round(funds.reduce((a, f) => a + f.weight * f.bondRatio, 0)),
    cash: round(funds.reduce((a, f) => a + f.weight * f.cashRatio, 0)),
  };
  assetExposure.other = round(Math.max(0, 1 - assetExposure.equity - assetExposure.bond - assetExposure.cash));

  // ---- 基金间重仓重叠
  const pairs = [];
  for (let i = 0; i < funds.length; i++) {
    for (let j = i + 1; j < funds.length; j++) {
      const A = funds[i];
      const B = funds[j];
      if (!A.topHoldings.length || !B.topHoldings.length) continue;
      const mapB = new Map(B.topHoldings.map((s) => [s.code, s.weight]));
      let ov = 0;
      for (const s of A.topHoldings) {
        if (mapB.has(s.code)) ov += Math.min(s.weight, mapB.get(s.code));
      }
      pairs.push({
        a: A.name || A.code,
        b: B.name || B.code,
        overlap: round(ov),
        shared: A.topHoldings.filter((s) => mapB.has(s.code)).map((s) => s.name),
      });
    }
  }
  const coverage = funds.reduce((a, f) => a + f.weight * f.topHoldingsCoverage, 0);
  const overlap = {
    pairs: pairs.sort((x, y) => y.overlap - x.overlap).slice(0, 10),
    avg: pairs.length ? round(pairs.reduce((a, p) => a + p.overlap, 0) / pairs.length) : null,
    max: pairs.length ? round(Math.max(...pairs.map((p) => p.overlap))) : null,
    coverage: round(coverage),
    note:
      coverage < TH.overlapMinCoverage
        ? '前十大重仓覆盖不足，重叠度只能作为下限参考'
        : '基于前十大重仓计算，仍可能低估真实重叠',
  };

  // ---- 穿透后的个股暴露
  const stockMap = new Map();
  for (const f of funds) {
    for (const s of f.topHoldings) {
      const cur = stockMap.get(s.code) || { code: s.code, name: s.name, exposure: 0, funds: [] };
      cur.exposure += f.weight * s.weight;
      cur.funds.push({ fund: f.name || f.code, contribution: round(f.weight * s.weight) });
      stockMap.set(s.code, cur);
    }
  }
  const stockExposure = [...stockMap.values()]
    .sort((a, b) => b.exposure - a.exposure)
    .slice(0, 15)
    .map((s) => ({ ...s, exposure: round(s.exposure), funds: s.funds.sort((x, y) => y.contribution - x.contribution) }));

  // ---- 主题暴露
  // 股票型基金按"持仓穿透"汇总：stockThemes 把股票代码映射到主题，暴露 = Σ w_i × h_ik。
  // 这样能抓到跨基金的主题集中（三只基金各持不同比例的白酒股）。
  // 没有股票持仓的基金（债券/货币/商品）用基金级 theme 标签整只计入。
  // 权益基金的前十大之外的持仓看不到，所以主题暴露是下限；未映射部分计入 unlabeled。
  const stockThemes = input.stockThemes && typeof input.stockThemes === 'object' ? input.stockThemes : {};
  const themeBuckets = new Map();
  let stockThemeCovered = 0;
  let fundThemeCovered = 0;
  for (const f of funds) {
    if (f.topHoldings.length) {
      for (const s of f.topHoldings) {
        const th = stockThemes[s.code] || stockThemes[s.name];
        if (!th) continue;
        const e = f.weight * s.weight;
        stockThemeCovered += e;
        const cur = themeBuckets.get(th) || { theme: th, exposure: 0, source: 'holdings' };
        cur.exposure += e;
        themeBuckets.set(th, cur);
      }
    } else if (f.theme) {
      fundThemeCovered += f.weight;
      const cur = themeBuckets.get(f.theme) || { theme: f.theme, exposure: 0, source: 'fund' };
      cur.exposure += f.weight;
      themeBuckets.set(f.theme, cur);
    }
  }
  const themeExposure = [...themeBuckets.values()]
    .map((t) => ({ theme: t.theme, exposure: round(t.exposure), source: t.source }))
    .sort((a, b) => b.exposure - a.exposure);
  const themeCoverage = {
    holdings: round(stockThemeCovered),
    fundLevel: round(fundThemeCovered),
    unlabeled: round(Math.max(0, 1 - stockThemeCovered - fundThemeCovered)),
  };
  const themeCoverageOk = stockThemeCovered + fundThemeCovered >= TH.themeMinCoverage;

  // ---- 风险
  // 货币基金没有可用的净值序列（pingzhongdata 给的是万份收益/七日年化），
  // 按类别默认波动率、与其他资产零相关处理，不影响其余基金用真实相关系数。
  const navFunds = funds.filter((f) => f.type !== 'money');
  const withNav = navFunds.filter((f) => f.navSeries && f.navSeries.length > MIN_ALIGNED_POINTS);
  let risk = { method: 'unavailable', portfolioVol: null, maxDrawdown: null };
  if (navFunds.length && withNav.length === navFunds.length) {
    const retMaps = withNav.map((f) => dailyReturns(f.navSeries));
    const commonDates = [...retMaps[0].keys()].filter((d) => retMaps.every((m) => m.has(d))).sort();
    if (commonDates.length >= MIN_ALIGNED_POINTS) {
      const aligned = retMaps.map((m) => commonDates.map((d) => m.get(d)));
      const navIdx = funds.map((f) => withNav.indexOf(f)); // 货币基金为 -1
      const vols = funds.map((f, i) =>
        navIdx[i] === -1 ? defaultClass(f.type).vol : stdev(aligned[navIdx[i]]) * Math.sqrt(TRADING_DAYS),
      );
      let varP = 0;
      for (let i = 0; i < funds.length; i++) {
        for (let j = 0; j < funds.length; j++) {
          let rho = 1;
          if (i !== j) {
            rho = navIdx[i] === -1 || navIdx[j] === -1 ? 0 : pearson(aligned[navIdx[i]], aligned[navIdx[j]]) ?? CROSS_CLASS_CORR;
          }
          varP += funds[i].weight * funds[j].weight * vols[i] * vols[j] * rho;
        }
      }
      let peak = 1;
      let nav = 1;
      let maxDD = 0;
      for (let t = 0; t < commonDates.length; t++) {
        const r = funds.reduce((a, f, i) => a + (navIdx[i] === -1 ? 0 : f.weight * aligned[navIdx[i]][t]), 0);
        nav *= 1 + r;
        peak = Math.max(peak, nav);
        maxDD = Math.max(maxDD, 1 - nav / peak);
      }
      risk = {
        method: 'nav-correlation',
        alignedPoints: commonDates.length,
        portfolioVol: round(Math.sqrt(Math.max(varP, 0))),
        maxDrawdown: round(maxDD),
        fundVol: funds.map((f, i) => ({ code: f.code, name: f.name, vol: round(vols[i]) })),
      };
    }
  }
  if (risk.method === 'unavailable') {
    const vols = funds.map((f) => {
      if (f.volatility !== null) return f.volatility;
      const s = f.navSeries;
      if (s && s.length > MIN_ALIGNED_POINTS) {
        const r = [...dailyReturns(s).values()];
        const sd = stdev(r);
        if (sd !== null) return sd * Math.sqrt(TRADING_DAYS);
      }
      if (f.type !== 'money') {
        dataGaps.push({ code: f.code, name: f.name, assumed: ['volatility'], reason: '无净值序列，用类别默认波动率' });
      }
      return defaultClass(f.type).vol;    });
    let varP = 0;
    for (let i = 0; i < funds.length; i++) {
      for (let j = 0; j < funds.length; j++) {
        const rho = i === j ? 1 : funds[i].type === funds[j].type ? SAME_CLASS_CORR : CROSS_CLASS_CORR;
        varP += funds[i].weight * funds[j].weight * vols[i] * vols[j] * rho;
      }
    }
    const ddFunds = funds.filter((f) => f.maxDrawdown !== null);
    risk = {
      method: 'assumed-correlation',
      portfolioVol: round(Math.sqrt(Math.max(varP, 0))),
      maxDrawdown: ddFunds.length
        ? round(ddFunds.reduce((a, f) => a + f.weight * f.maxDrawdown, 0) / ddFunds.reduce((a, f) => a + f.weight, 0))
        : null,
      note: `相关系数按同类 ${SAME_CLASS_CORR}、跨类 ${CROSS_CLASS_CORR} 假设，仅供量级参考`,
      fundVol: funds.map((f, i) => ({ code: f.code, name: f.name, vol: round(vols[i]) })),
    };
  }

  // ---- 费率拖累
  const feeDrag = {
    annual: round(funds.reduce((a, f) => a + f.weight * f.fees, 0), 6),
    byFund: funds
      .map((f) => ({ code: f.code, name: f.name, fees: round(f.fees, 6), contribution: round(f.weight * f.fees, 6) }))
      .sort((a, b) => b.contribution - a.contribution),
  };

  // ---- 诊断
  const flags = [];
  const add = (id, title, lvl, value, threshold, detail) => {
    if (lvl && lvl !== 'green') flags.push({ id, title, level: lvl, value, threshold, detail });
  };

  add(
    'single-fund',
    '单只基金集中度',
    level(concentration.top1, TH.singleFund),
    concentration.top1,
    TH.singleFund,
    `${concentration.top1Name} 占 ${pct(concentration.top1)}`,
  );
  add('hhi', '组合分散度（HHI）', level(hhi, TH.hhi), round(hhi), TH.hhi, `有效基金数 ≈ ${concentration.effectiveN}`);

  for (const [groups, th, id, title, label] of [
    [managerExposure, TH.managerGroup, 'same-manager', '同一基金经理管理多只基金', '基金经理'],
    [companyExposure, TH.companyGroup, 'same-company', '同一管理人管理多只基金', '管理人'],
  ]) {
    const g = groups.find((x) => x.funds.length >= 2);
    const lvl = g ? level(g.exposure, th) : null;
    if (g && lvl && lvl !== 'green') {
      flags.push({
        id,
        title,
        level: lvl,
        value: g.exposure,
        threshold: th,
        detail: `${label} ${g.name} 管理 ${g.funds.length} 只基金，合计 ${pct(g.exposure)}：${g.funds.join('、')}`,
      });
    }
  }

  const band = TH.equityBand[riskProfile];
  const eq = assetExposure.equity;
  const dev = eq > band[1] ? eq - band[1] : eq < band[0] ? band[0] - eq : 0;
  add(
    'equity-vs-profile',
    '穿透后权益仓位 vs 风险偏好',
    dev > TH.equityDeviation.red ? 'red' : dev > TH.equityDeviation.yellow ? 'yellow' : 'green',
    eq,
    { band, ...TH.equityDeviation },
    `权益 ${pct(eq)}，${riskProfile} 目标区间 ${pct(band[0], 0)}–${pct(band[1], 0)}，偏离 ${pct(dev)}`,
  );

  if (themeExposure.length) {
    const top = themeExposure[0];
    const lvl = level(top.exposure, TH.theme);
    // 主题暴露是下限：超过阈值即可判定；未超过且覆盖不足时不当作"安全"
    if (lvl && lvl !== 'green') {
      flags.push({
        id: 'theme',
        title: '主题/行业集中度',
        level: lvl,
        value: top.exposure,
        threshold: TH.theme,
        detail: `${top.theme} 穿透后至少占 ${pct(top.exposure)}（未标注 ${pct(themeCoverage.unlabeled)}）`,
      });
    }
  }
  if (stockExposure.length) {
    const top = stockExposure[0];
    add('single-stock', '穿透后单只个股暴露', level(top.exposure, TH.singleStock), top.exposure, TH.singleStock, `${top.name} 穿透后占 ${pct(top.exposure)}，来自 ${top.funds.length} 只基金`);
  }
  if (overlap.avg !== null && coverage >= TH.overlapMinCoverage) {
    add('overlap', '基金间重仓重叠', level(overlap.avg, TH.overlap), overlap.avg, TH.overlap, `平均两两重叠 ${pct(overlap.avg)}，最高 ${pct(overlap.max)}`);
  }
  for (const f of funds) {
    if (f.scaleYi !== null) {
      const lvl = levelBelow(f.scaleYi, TH.miniFund);
      if (lvl && lvl !== 'green') {
        flags.push({
          id: 'mini-fund',
          title: '迷你基金规模风险',
          level: lvl,
          value: f.scaleYi,
          threshold: TH.miniFund,
          detail: `${f.name || f.code} 规模 ${f.scaleYi} 亿元，存在清盘与流动性风险`,
        });
      }
    }
    if (f.managerYears !== null && f.managerYears < TH.managerYears.yellow) {
      flags.push({
        id: 'manager-tenure',
        title: '基金经理任职时间短',
        level: 'yellow',
        value: f.managerYears,
        threshold: TH.managerYears,
        detail: `${f.name || f.code} 现任经理任职 ${f.managerYears} 年`,
      });
    }
  }
  add('fee-drag', '费率拖累', level(feeDrag.annual, TH.feeDrag), feeDrag.annual, TH.feeDrag, `组合年化费率约 ${pct(feeDrag.annual)}`);
  add('portfolio-vol', '组合波动率', level(risk.portfolioVol, TH.portfolioVol), risk.portfolioVol, TH.portfolioVol, `估算年化波动率 ${pct(risk.portfolioVol)}（${risk.method}）`);
  if (riskProfile !== 'conservative') {
    const cashLike = funds.reduce((a, f) => a + (f.type === 'money' ? f.weight : 0), 0);
    add('cash-drag', '货币基金占比', cashLike > TH.cashDrag.yellow ? 'yellow' : 'green', round(cashLike), TH.cashDrag, `货币基金占 ${pct(cashLike)}，可能拖累长期收益`);
  }

  const reds = flags.filter((f) => f.level === 'red').length;
  const yellows = flags.filter((f) => f.level === 'yellow').length;
  // 黄项之间常有相关性（重叠、个股、主题往往同源），扣分设上限，避免同一风险被重复惩罚
  const score = Math.max(0, 100 - reds * 15 - Math.min(25, yellows * 5));
  const grade = score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 55 ? 'C' : 'D';
  const confidence = dataGaps.length === 0 ? 'high' : dataGaps.length <= Math.ceil(funds.length / 2) ? 'medium' : 'low';

  return {
    generatedAt: new Date().toISOString(),
    input: { fundCount: funds.length, riskProfile, totalAmount: totalAmount ? round(totalAmount, 2) : null, weightSource },
    weights: funds.map((f) => ({
      code: f.code,
      name: f.name,
      type: f.type,
      fundTypeRaw: f.fundTypeRaw,
      weight: round(f.weight),
      amount: f.amount,
      theme: f.theme,
    })),
    concentration,
    managerExposure,
    companyExposure,
    assetExposure,
    overlap,
    stockExposure,
    themeExposure,
    themeCoverage,
    risk,
    feeDrag,
    flags: flags.sort((a, b) => (a.level === b.level ? 0 : a.level === 'red' ? -1 : 1)),
    score,
    grade,
    confidence,
    dataGaps,
  };
}

// ---------------------------------------------------------------- CLI
async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    return;
  }
  const [cmd, inputPath] = args;
  const opt = (name, fallback) => {
    const i = args.indexOf(name);
    return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
  };
  if (!inputPath) throw new Error('缺少输入文件路径');

  if (cmd === 'build') {
    await build(inputPath, opt('--out', null), Number(opt('--nav', 250)));
  } else if (cmd === 'compute') {
    const result = compute(JSON.parse(readFileSync(inputPath, 'utf-8')));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    throw new Error(`未知子命令: ${cmd}`);
  }
}

main().catch((e) => {
  console.error(`错误: ${e.message}`);
  process.exit(1);
});
