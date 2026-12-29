// 佛像详情页顶部「此刻 N 人与你同修」的同修人数
// 规则：
//  1. 每日 0 点（北京时间）重置，当天的整个波动序列由「日期 + 盐」种子确定，所有用户同一时刻看到的人数一致
//  2. 进入页面时在人数范围 [min, max] 内取起始值，之后每 1 秒按波动范围 [waveMin, waveMax] 随机加减（waveMin 可为负数）
//  3. 人数永远不会到达「波动最大人数」cap：接近上限时减多加少，并且每一步都保证结果 < cap
// 小程序端 utils/onlineCount.js 使用同一套算法，按秒自行推进，避免每秒请求接口
const crypto = require('crypto');
const moment = require('moment');
const { getConfig } = require('../config/db');

const DEFAULTS = { min: 100, max: 1000, waveMin: -20, waveMax: 100, cap: 1200, salt: 'linshan' };
const TAG_IDS = ['平安', '健康', '财运', '学业', '事业', '姻缘'];

// 时长键 → 小时数
const DURATION_HOURS = { '1h': 1, '1d': 24, '7d': 168, '49d': 1176 };
const DURATION_LABELS = { '1h': '一小时', '1d': '一日', '7d': '七日', '49d': '四十九日' };

const DEFAULT_OIL_OPTIONS = [
  { key: '1h', label: '一小时', free: true, vipOnly: false, cost: 0, desc: '免费' },
  { key: '1d', label: '一日', free: false, vipOnly: true, cost: 50, desc: '50 宝石' },
  { key: '7d', label: '七日', free: false, vipOnly: true, cost: 199, desc: '199 宝石' },
  { key: '49d', label: '四十九日', free: false, vipOnly: true, cost: 699, desc: '699 宝石' }
];

const DEFAULT_FLOWERS = [
  { key: 'normal', label: '普通花', image: '', free: true, vipOnly: false, cost: 0, desc: '免费' },
  { key: 'lily', label: '百合', image: '', free: false, vipOnly: true, cost: 50, desc: '50 宝石' },
  { key: 'carnation', label: '康乃馨', image: '', free: false, vipOnly: true, cost: 50, desc: '50 宝石' },
  { key: 'chrysanthemum', label: '菊花', image: '', free: false, vipOnly: true, cost: 50, desc: '50 宝石' }
];

// ---------- 同修人数 ----------
function toInt(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeOnline(raw) {
  raw = raw || {};
  let min = toInt(raw.min, DEFAULTS.min);
  let max = toInt(raw.max, DEFAULTS.max);
  if (min < 0) min = 0;
  if (max < min) max = min;
  let waveMin = toInt(raw.waveMin, DEFAULTS.waveMin);
  let waveMax = toInt(raw.waveMax, DEFAULTS.waveMax);
  if (waveMax < 0) waveMax = 0;
  if (waveMin > waveMax) waveMin = waveMax;
  // 波动最大人数必须大于人数范围上限，否则初始值就可能到达上限
  let cap = toInt(raw.cap, DEFAULTS.cap);
  if (cap <= max) cap = max + Math.max(100, Math.ceil((max - min) * 0.5));
  return { min, max, waveMin, waveMax, cap, salt: String(raw.salt || DEFAULTS.salt) };
}

// 32 位整数伪随机数生成器（mulberry32），服务端与小程序端完全一致
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rnd, lo, hi) {
  return lo + Math.floor(rnd() * (hi - lo + 1));
}

// 当前这一秒的人数变化：接近波动最大人数时减多加少，且永远不到达上限
function stepCount(cfg, value, rnd) {
  const span = Math.max(1, cfg.max - cfg.min);
  const near = cfg.cap - value <= Math.max(10, Math.round(span * 0.2));
  let delta;
  if (near) {
    // 减多：多数情况按整个波动范围向下；加少：少数情况只小幅向上（最多 5 人）
    if (rnd() < 0.75) {
      delta = randInt(rnd, Math.min(cfg.waveMin, -1), 0);
    } else {
      delta = randInt(rnd, 1, Math.max(1, Math.min(cfg.waveMax, 5)));
    }
  } else {
    delta = randInt(rnd, cfg.waveMin, cfg.waveMax);
  }
  let next = value + delta;
  if (next >= cfg.cap) next = Math.min(value - 1, cfg.cap - 1);
  if (next < cfg.min) next = cfg.min;
  if (next >= cfg.cap) next = cfg.cap - 1;
  return next;
}

// 从当天 0 点开始推进 elapsed 秒后的人数
function sequenceValue(cfg, seed, elapsedSeconds) {
  const rnd = mulberry32(seed);
  let value = randInt(rnd, cfg.min, cfg.max);
  const steps = Math.max(0, elapsedSeconds | 0);
  for (let i = 0; i < steps; i++) value = stepCount(cfg, value, rnd);
  return value;
}

function dayStartMs(now) {
  return moment(now).utcOffset(480).startOf('day').valueOf();
}

function seedFor(dayKey, salt) {
  const buf = crypto.createHash('sha256').update(`${dayKey}|${salt}`).digest();
  return buf.readUInt32BE(0);
}

// 当前时刻的同修人数快照：小程序据此在本地按秒推进
function onlineSnapshot(now) {
  const chanlinConfig = getConfig('chanlinConfig') || {};
  const cfg = normalizeOnline(chanlinConfig.online);
  const t = now || Date.now();
  const start = dayStartMs(t);
  const dayKey = moment(t).utcOffset(480).format('YYYY-MM-DD');
  const seed = seedFor(dayKey, cfg.salt);
  const elapsed = Math.floor((t - start) / 1000);
  return {
    value: sequenceValue(cfg, seed, elapsed),
    seed,
    start,
    serverNow: t,
    min: cfg.min,
    max: cfg.max,
    waveMin: cfg.waveMin,
    waveMax: cfg.waveMax,
    cap: cfg.cap
  };
}

// ---------- 福卡图池 ----------
// 普通福卡 / 活动福卡由开关 mode 决定，每张等概率；为空时依次回退到旧配置
function dedupe(list) {
  return Array.from(new Set((Array.isArray(list) ? list : []).filter(Boolean)));
}

function fukaPool() {
  const fukaConfig = getConfig('fukaConfig') || {};
  const mode = fukaConfig.mode === 'activity' ? 'activity' : 'normal';
  let pool = dedupe(mode === 'activity' ? fukaConfig.activity : fukaConfig.normal);
  // 回退顺序：禅林配置里的「福卡背景图池」→ 最早的默认图池（picsum 占位图）
  if (!pool.length) pool = dedupe((getConfig('chanlinConfig') || {}).fukaBackgrounds);
  if (!pool.length) pool = dedupe(fukaConfig.backgrounds);
  return { mode, pool };
}

// 等概率随机取一张（crypto.randomInt 无取模偏差）
function pickUniform(list) {
  const uniq = dedupe(list);
  if (uniq.length === 0) return null;
  if (uniq.length === 1) return uniq[0];
  return uniq[crypto.randomInt(uniq.length)];
}

// ---------- 配置整理（后台保存时调用） ----------
function normalizeOptions(list, defaults) {
  const src = Array.isArray(list) && list.length ? list : defaults;
  return defaults.map(def => {
    const hit = (src || []).find(o => o && o.key === def.key) || {};
    const cost = Math.max(0, toInt(hit.cost, def.cost));
    return {
      key: def.key,
      label: String(hit.label || def.label).slice(0, 10),
      free: cost === 0,
      vipOnly: hit.vipOnly === undefined ? !!def.vipOnly : !!hit.vipOnly,
      cost,
      desc: String(hit.desc || def.desc).slice(0, 20)
    };
  });
}

function normalizeFlowers(list) {
  const src = Array.isArray(list) && list.length ? list : DEFAULT_FLOWERS;
  return src.slice(0, 4).map((item, index) => {
    const def = DEFAULT_FLOWERS[index] || {};
    return {
      key: String(item.key || def.key),
      label: String(item.label || def.label).slice(0, 10),
      image: String(item.image || ''),
      free: !!item.free || Number(item.cost) === 0,
      vipOnly: !!item.vipOnly,
      cost: Math.max(0, toInt(item.cost, def.cost)),
      desc: String(item.desc || def.desc).slice(0, 20)
    };
  });
}

// 固定标签：平安/健康/财运/学业/事业/姻缘 一对一对应佛像，不可重复
function normalizeTags(list, buddhaIds) {
  const used = new Set();
  return TAG_IDS.map(id => {
    const hit = (Array.isArray(list) ? list : []).find(t => t && t.id === id) || {};
    const buddhaId = toInt(hit.buddhaId, 0);
    const ok = buddhaId > 0 && buddhaIds.indexOf(buddhaId) > -1 && !used.has(buddhaId);
    if (ok) used.add(buddhaId);
    return { id, buddhaId: ok ? buddhaId : 0 };
  });
}

function normalizeChanlinConfig(body, buddhaIds) {
  const src = body || {};
  const banner = src.banner && typeof src.banner === 'object' ? src.banner : { image: typeof src.banner === 'string' ? src.banner : '', link: '' };
  return {
    banner: { image: String(banner.image || ''), link: String(banner.link || '') },
    defaultLampImage: String(src.defaultLampImage || ''),
    luckyNumberBg: String(src.luckyNumberBg || ''),
    fukaBackgrounds: dedupe(src.fukaBackgrounds),
    fukaBlessings: Array.isArray(src.fukaBlessings) ? src.fukaBlessings : [],
    buddhaBg: String(src.buddhaBg || ''),
    online: normalizeOnline(src.online),
    tags: normalizeTags(src.tags, buddhaIds),
    oil: {
      title: String((src.oil && src.oil.title) || '敬添灯油 · 选择时长'),
      subtitle: String((src.oil && src.oil.subtitle) || '普通用户每日免费 1 次（仅限一小时），开通会员解锁更长供奉时长'),
      options: normalizeOptions(src.oil && src.oil.options, DEFAULT_OIL_OPTIONS)
    },
    candle: {
      title: String((src.candle && src.candle.title) || '敬点长明烛 · 选择时长'),
      subtitle: String((src.candle && src.candle.subtitle) || '普通用户每日免费 1 次（仅限一小时），开通会员解锁更长供奉时长'),
      options: normalizeOptions(src.candle && src.candle.options, DEFAULT_OIL_OPTIONS)
    },
    flowers: normalizeFlowers(src.flowers),
    flowerHours: Math.max(1, Math.min(720, toInt(src.flowerHours, 1))),
    flowerTitle: String(src.flowerTitle || '敬献心花 · 选择花束'),
    flowerSubtitle: String(src.flowerSubtitle || '普通用户每日免费献 1 束普通花，开通会员解锁百合、康乃馨、菊花'),
    // 丰碑（纪念卡）详情页通用图：背景图（竖屏比例）与蜡烛图，全部纪念卡详情页生效
    monumentBg: String(src.monumentBg || ''),
    monumentCandleImage: String(src.monumentCandleImage || '')
  };
}

function normalizeFukaConfig(body) {
  const src = body || {};
  const old = getConfig('fukaConfig') || {};
  return {
    ...old,
    ...src,
    mode: src.mode === 'activity' ? 'activity' : 'normal',
    normal: dedupe(src.normal),
    activity: dedupe(src.activity)
  };
}

// 时长选项对当前用户的可用性
function optionsForUser(options, isVip) {
  return options.map(o => ({
    key: o.key,
    label: o.label,
    desc: o.cost > 0 ? (o.desc || `${o.cost} 宝石`) : (o.desc || '免费'),
    cost: o.cost,
    free: o.cost === 0,
    vipOnly: !!o.vipOnly,
    hours: DURATION_HOURS[o.key] || 1,
    locked: !isVip && !!o.vipOnly
  }));
}

module.exports = {
  DURATION_HOURS,
  DURATION_LABELS,
  DEFAULT_OIL_OPTIONS,
  DEFAULT_FLOWERS,
  TAG_IDS,
  normalizeOnline,
  mulberry32,
  stepCount,
  sequenceValue,
  onlineSnapshot,
  fukaPool,
  pickUniform,
  normalizeChanlinConfig,
  normalizeFukaConfig,
  optionsForUser
};
