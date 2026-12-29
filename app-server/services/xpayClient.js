// 虚拟支付（小程序 xpay）公共能力：配置读取、签名、主动查单、消息推送验签 / 解密
// 配置全部来自 .env（代码里不再写默认值）：
//   WECHAT_APPID        小程序 AppID
//   XPAY_OFFER_ID       虚拟支付 支付应用ID（OfferID）
//   XPAY_APP_KEY        虚拟支付 现网 AppKey
//   XPAY_ENV            0 正式 / 1 沙箱
//   XPAY_NOTIFY_TOKEN   发货推送配置里填的 Token（回调验签用，必填才允许验签）
//   XPAY_NOTIFY_AES_KEY 发货推送配置里的消息加密密钥（安全模式必填，明文模式可留空）
const crypto = require('crypto');
const axios = require('axios');
const { getAccessToken } = require('../config/wxToken');

let cachedConfig = null;

// 读取配置；缺少必填项时抛出明确错误（只在第一次调用时读取，之后可手动 reset）
function config() {
  if (cachedConfig) return cachedConfig;
  const env = parseInt(process.env.XPAY_ENV || '0', 10);
  const cfg = {
    appid: (process.env.WECHAT_APPID || process.env.WX_APPID || '').trim(),
    offerId: (process.env.XPAY_OFFER_ID || '').trim(),
    appKey: (process.env.XPAY_APP_KEY || '').trim(),
    mchId: (process.env.XPAY_MCH_ID || '').trim(),
    env: env === 1 ? 1 : 0,
    notifyToken: (process.env.XPAY_NOTIFY_TOKEN || '').trim(),
    notifyAesKey: (process.env.XPAY_NOTIFY_AES_KEY || '').trim()
  };
  const missing = [];
  if (!cfg.appid) missing.push('WECHAT_APPID');
  if (!cfg.offerId) missing.push('XPAY_OFFER_ID');
  if (!cfg.appKey) missing.push('XPAY_APP_KEY');
  if (missing.length) {
    throw new Error('虚拟支付配置缺失，请在 .env 中设置：' + missing.join('、'));
  }
  cachedConfig = cfg;
  return cfg;
}

function resetConfig() {
  cachedConfig = null;
}

function hmacSha256Hex(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

// 生成随机字符串
function generateNonceStr() {
  return Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
}

// 生成订单号
function generateOrderNo(userId) {
  return 'VP' + Date.now() + userId + Math.random().toString(36).substring(2, 6).toUpperCase();
}

/**
 * 生成拉起支付所需的 signData / paySig / signature
 * @param {Object} p { productId, goodsPrice(分), buyQuantity, outTradeNo, attach, sessionKey }
 */
function buildPaySign(p) {
  const cfg = config();
  const signDataObj = {
    offerId: cfg.offerId,
    buyQuantity: p.buyQuantity,
    env: cfg.env,
    currencyType: 'CNY',
    productId: p.productId,
    goodsPrice: p.goodsPrice,
    outTradeNo: p.outTradeNo,
    attach: typeof p.attach === 'string' ? p.attach : JSON.stringify(p.attach)
  };
  // signData 必须是 JSON 字符串，字段顺序固定
  const signData = JSON.stringify(signDataObj);
  return {
    signData,
    // 支付签名：HMAC-SHA256(AppKey, uri + '&' + signData)
    paySig: hmacSha256Hex(cfg.appKey, 'requestVirtualPayment&' + signData),
    // 用户态签名：HMAC-SHA256(sessionKey, signData)
    signature: hmacSha256Hex(p.sessionKey, signData)
  };
}

/**
 * 主动查单（微信官方接口 POST /xpay/query_order）
 * @param {string} openid 用户 openid
 * @param {string} orderNo 业务订单号 outTradeNo
 * @returns {Promise<Object|null>} 微信返回的 order 对象；查询失败返回 null
 */
async function queryOrder(openid, orderNo) {
  const cfg = config();
  if (!openid || !orderNo) return null;
  const accessToken = await getAccessToken();
  const body = JSON.stringify({ openid, env: cfg.env, order_id: orderNo });
  const paySig = hmacSha256Hex(cfg.appKey, '/xpay/query_order&' + body);
  const res = await axios({
    method: 'POST',
    url: 'https://api.weixin.qq.com/xpay/query_order',
    params: { access_token: accessToken, pay_sig: paySig },
    data: body,
    headers: { 'Content-Type': 'application/json' },
    timeout: 10000
  });
  const data = res.data || {};
  if (data.errcode === 268490002 && /不存在/.test(String(data.errmsg))) {
    // 微信侧没有这笔订单（用户未完成支付、支付弹窗被关闭），属于正常情况
    return null;
  }
  if (data.errcode !== 0) {
    throw new Error('query_order 失败: ' + JSON.stringify(data));
  }
  return data.order || null;
}

// 微信订单状态：2 已支付待发货 / 3 发货中 / 4 已发货 视为已支付
function isPaidStatus(status) {
  return [2, 3, 4].indexOf(Number(status)) > -1;
}

// ---------- 消息推送（发货推送）验签 ----------

// 校验 signature = sha1(字典序排序(token, timestamp, nonce))
function checkSignature(token, timestamp, nonce, signature) {
  if (!token || !timestamp || !nonce || !signature) return false;
  const expected = crypto.createHash('sha1')
    .update([token, timestamp, nonce].sort().join(''), 'utf8')
    .digest('hex');
  return expected === String(signature);
}

/**
 * 解析推送内容：明文模式直接是 JSON；安全模式 body 为 { Encrypt, MsgSignature, TimeStamp, Nonce }
 * 安全模式下先校验 MsgSignature 再用 EncodingAESKey 解密
 * @returns {Object} 解析后的消息对象；校验失败抛错
 */
function parseNotifyBody(rawBody, query) {
  const cfg = config();
  const q = query || {};
  let body = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;

  if (body && body.Encrypt) {
    // 安全模式：MsgSignature = sha1(字典序排序(Token, TimeStamp, Nonce, Encrypt))
    // URL 上可能带也可能不带 signature 参数，带了就一并校验
    const ts = body.TimeStamp || q.timestamp || q.msg_timestamp;
    const nonce = body.Nonce || q.nonce;
    if ((q.signature || q.msg_signature) && !checkSignature(cfg.notifyToken, ts, nonce, q.signature || q.msg_signature)) {
      throw new Error('发货推送 URL 签名校验失败');
    }
    if (!msgSignature(cfg.notifyToken, ts, nonce, body.Encrypt, body.MsgSignature || q.msg_signature)) {
      throw new Error('发货推送消息体签名校验失败（请确认 XPAY_NOTIFY_TOKEN 与后台一致）');
    }
    if (!cfg.notifyAesKey) {
      throw new Error('推送为安全模式，请在 .env 中设置 XPAY_NOTIFY_AES_KEY');
    }
    const plain = decryptMessage(body.Encrypt, cfg.notifyAesKey, cfg.appid);
    body = JSON.parse(plain);
  } else {
    // 明文模式：只校验 URL 参数签名
    if (!checkSignature(cfg.notifyToken, q.timestamp || q.msg_timestamp, q.nonce, q.signature || q.msg_signature)) {
      throw new Error('发货推送签名校验失败（请确认 XPAY_NOTIFY_TOKEN 与后台一致）');
    }
  }
  if (!body || typeof body !== 'object') {
    throw new Error('发货推送内容为空');
  }
  return body;
}

// 加密消息签名：sha1(字典序排序(token, timestamp, nonce, encrypt))
function msgSignature(token, timestamp, nonce, encrypt, signature) {
  if (!token || !timestamp || !nonce || !encrypt || !signature) return false;
  const expected = crypto.createHash('sha1')
    .update([token, timestamp, nonce, encrypt].sort().join(''), 'utf8')
    .digest('hex');
  return expected === String(signature);
}

// 微信消息体 AES-256-CBC 解密：key = Base64Decode(EncodingAESKey + '=')，iv = key 前 16 字节
function decryptMessage(encrypt, encodingAesKey, appid) {
  const key = Buffer.from(encodingAesKey + '=', 'base64');
  const iv = key.slice(0, 16);
  const cipherBuf = Buffer.from(encrypt, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  decipher.setAutoPadding(false);
  let buf = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
  // 去掉 PKCS#7 补位（按字节处理，避免随机头被当作多字节字符）
  const pad = buf[buf.length - 1];
  if (pad >= 1 && pad <= 32) buf = buf.slice(0, buf.length - pad);
  // 明文结构：random(16) + msg_len(4, 网络字节序) + msg + appid
  const len = buf.readUInt32BE(16);
  const msg = buf.slice(20, 20 + len).toString('utf8');
  const appIdInMsg = buf.slice(20 + len).toString('utf8');
  if (appid && appIdInMsg !== appid) {
    throw new Error('推送消息 AppID 校验失败');
  }
  return msg;
}

module.exports = {
  config,
  resetConfig,
  generateNonceStr,
  generateOrderNo,
  buildPaySign,
  queryOrder,
  isPaidStatus,
  checkSignature,
  msgSignature,
  parseNotifyBody,
  decryptMessage
};
