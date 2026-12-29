// 会员等级配置（系统配置：最多 4 个等级，每个等级有名称 / 价格 / 周期）与到期时间计算
// 周期：7d = 7天，1m = 一个自然月，1y = 一个自然年，forever = 永久（到期时间固定 2099 年 1 月 1 日）
const { getConfig } = require('../config/db');

const PERIODS = {
  '7d': { label: '7天', unit: '/7天', orderLabel: '7天' },
  '1m': { label: '一月', unit: '/月', orderLabel: '一月' },
  '1y': { label: '一年', unit: '/年', orderLabel: '一年' },
  'forever': { label: '永久', unit: '/永久', orderLabel: '永久' }
};
const PERIOD_KEYS = Object.keys(PERIODS);
const FOREVER_EXPIRE = '2099-01-01T00:00:00+08:00';
const BJ_OFFSET = 8 * 60 * 60 * 1000;

function normalizePeriod(period) {
  return PERIOD_KEYS.indexOf(period) > -1 ? period : '1y';
}

// 单个等级的标准化：名称 ≤ 20 字、价格 > 0、周期合法；xpayProductId 为虚拟支付道具 ID（留空用 vip_year）
const MAX_LEVELS = 4;
function normalizeLevel(raw, index) {
  const src = raw || {};
  const price = parseFloat(src.price);
  return {
    id: String(src.id || '').trim() || `lv${index + 1}`,
    name: String(src.name || '').trim().slice(0, 20) || `会员${index + 1}`,
    price: isFinite(price) && price > 0 ? Math.round(price * 100) / 100 : 99,
    period: normalizePeriod(src.period),
    xpayProductId: String(src.xpayProductId || '').trim()
  };
}

// 全部会员等级（最多 4 个）。未配置 memberLevels 时沿用旧的单等级配置（vipName / memberPrice / vipPeriod）
function memberLevels() {
  const cfg = getConfig('systemConfig') || {};
  const list = Array.isArray(cfg.memberLevels) && cfg.memberLevels.length
    ? cfg.memberLevels
    : [{ id: 'lv1', name: cfg.vipName || '礼若会员', price: cfg.memberPrice || cfg.vipPrice, period: cfg.vipPeriod }];
  return list.slice(0, MAX_LEVELS).map(normalizeLevel);
}

// 当前生效的会员配置：不传 levelId 或找不到对应等级时取第一个等级
function memberConfig(levelId) {
  const list = memberLevels();
  const level = levelId ? (list.find(l => l.id === levelId) || list[0]) : list[0];
  return {
    id: level.id,
    name: level.name,
    price: level.price,
    period: level.period,
    periodLabel: PERIODS[level.period].label,
    periodUnit: PERIODS[level.period].unit,
    xpayProductId: level.xpayProductId || 'vip_year'
  };
}

// 月份天数上限（处理 1 月 31 日 + 1 月落到 2 月的情况）
function daysInMonth(year, monthIndex) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/**
 * 计算开通会员后的到期时间（按北京时间计算自然月 / 自然年）
 * @param {string} period 周期
 * @param {Date} [from] 起算时间，默认当前时间
 * @returns {string} ISO 时间字符串
 */
function computeVipExpire(period, from) {
  const key = normalizePeriod(period);
  if (key === 'forever') return FOREVER_EXPIRE;
  const base = from ? new Date(from.getTime()) : new Date();
  // 用北京时间做日期运算，避免服务器时区导致差一天
  const bj = new Date(base.getTime() + BJ_OFFSET);
  const y = bj.getUTCFullYear();
  const m = bj.getUTCMonth();
  const d = bj.getUTCDate();
  const h = bj.getUTCHours();
  const mi = bj.getUTCMinutes();
  const s = bj.getUTCSeconds();
  let ms;
  if (key === '7d') {
    ms = Date.UTC(y, m, d + 7, h, mi, s);
  } else if (key === '1m') {
    const nextM = m + 1;
    ms = Date.UTC(y, nextM, Math.min(d, daysInMonth(y, nextM)), h, mi, s);
  } else {
    const nextY = y + 1;
    // 2 月 29 日 + 一年落到 2 月 28 日
    ms = Date.UTC(nextY, m, Math.min(d, daysInMonth(nextY, m)), h, mi, s);
  }
  return new Date(ms - BJ_OFFSET).toISOString();
}

/**
 * 开通会员并写入到期时间
 * @param {number} userId
 * @param {Object} [options] { period, extend, vipType }
 *   extend = true 时从现有到期时间之后顺延（仍有会员时），否则从当前时间起算
 */
function grantVip(userId, options) {
  const opts = options || {};
  const { get, run } = require('../config/db');
  const user = get('SELECT id, isVip, vipExpireTime FROM users WHERE id = ?', [userId]);
  if (!user) return null;
  let from = new Date();
  if (opts.extend && user.isVip && user.vipExpireTime) {
    const expire = new Date(user.vipExpireTime);
    if (expire > from) from = expire;
  }
  const vipExpireTime = computeVipExpire(opts.period, from);
  run('UPDATE users SET isVip = 1, vipType = ?, vipExpireTime = ? WHERE id = ?',
    [opts.vipType === undefined ? 2 : opts.vipType, vipExpireTime, userId]);
  return vipExpireTime;
}

// 订单上展示的会员等级文案：等级名称（周期）
function levelText(order, cfg) {
  const c = cfg || memberConfig();
  if (order && order.vipName) {
    const p = PERIODS[order.vipPeriod] || PERIODS['1y'];
    return `${order.vipName}（${p.orderLabel}）`;
  }
  // 旧订单未记录等级：当时统一为一年
  return `${c.name}（一年）`;
}

module.exports = {
  PERIODS,
  PERIOD_KEYS,
  MAX_LEVELS,
  FOREVER_EXPIRE,
  normalizePeriod,
  normalizeLevel,
  memberLevels,
  memberConfig,
  computeVipExpire,
  grantVip,
  levelText
};
