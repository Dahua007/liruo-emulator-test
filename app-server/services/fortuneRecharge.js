// 宝石充值：1 元兑换多少宝石由后台「首页配置」决定（homeConfig.fortuneRate，默认 10）
// 固定档位：1 / 5 / 9 / 19 / 29 / 59 元，到账宝石 = 价格 × 兑换比例（无赠送）
// 接口仍支持 1~5000 元的整数金额（兼容旧版小程序的自定义金额）
const { getConfig } = require('../config/db');

const DEFAULT_RATE = 10;
const MIN_PRICE = 1;
const MAX_PRICE = 5000;
// 虚拟支付道具（需在微信公众平台登记），用「1 元道具 × 数量」的方式支付
const PRODUCT_ID = 'fortune_coin';
// 固定档位（元）
const TIERS = [1, 5, 9, 19, 29, 59];

// 1 元兑换的宝石（后台未配置或配置无效时用默认值）
function rate() {
  try {
    const cfg = getConfig('homeConfig') || {};
    const n = Number(cfg.fortuneRate);
    if (Number.isFinite(n) && n > 0) return Math.round(n * 100) / 100;
  } catch (e) {
    // 配置读取失败时用默认值
  }
  return DEFAULT_RATE;
}

// 充值金额（整数元）校验，返回规范化后的整数；不合法返回 0
function normalizePrice(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= MIN_PRICE && n <= MAX_PRICE ? n : 0;
}

// 某个金额能到账的宝石
function amountFor(price) {
  const p = normalizePrice(price);
  return p ? Math.floor(p * rate()) : 0;
}

// 小程序充值页需要的档位数据
function options() {
  const r = rate();
  return {
    rate: r,
    minPrice: MIN_PRICE,
    maxPrice: MAX_PRICE,
    tiers: TIERS.map((price) => ({ price, amount: Math.floor(price * r) }))
  };
}

module.exports = { PRODUCT_ID, MIN_PRICE, MAX_PRICE, rate, normalizePrice, amountFor, options };
