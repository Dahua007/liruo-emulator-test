// 虚拟支付主动查单补发：发货推送可能丢失或延迟，定时对待支付订单向微信 query_order，已支付则补发货
const db = require('../config/db');
const xpayClient = require('./xpayClient');

// 每 5 分钟跑一次；每次最多处理 50 单；只查 24 小时内创建的待支付订单（更早的微信侧已关闭）
const INTERVAL_MS = 5 * 60 * 1000;
const BATCH_LIMIT = 50;
const MAX_AGE_HOURS = 24;

let timer = null;

/**
 * 发货（幂等，发货推送回调与主动查单共用）：
 * 只有仍为待支付的订单会发货；宝石充值 → 入账并写明细；会员 → 开通会员
 * @returns {boolean} 是否本次完成了发货
 */
function deliverOrder(order) {
  if (!order || Number(order.status) !== 0) return false;
  // 条件更新保证并发下只发货一次
  const result = db.run(`UPDATE orders SET status = 1, payTime = datetime('now') WHERE id = ? AND status = 0`, [order.id]);
  if (!result || !result.changes) return false;
  deliver(order);
  return true;
}

/**
 * 对单个待支付订单主动查单，微信侧已支付则补发货
 * @returns {Promise<'delivered'|'pending'|'skipped'>}
 */
async function reconcileOrder(order) {
  if (!order || Number(order.status) !== 0) return 'skipped';
  const user = db.get('SELECT openid FROM users WHERE id = ?', [order.userId]);
  if (!user || !user.openid) return 'skipped';

  let remote;
  try {
    remote = await xpayClient.queryOrder(user.openid, order.id);
  } catch (err) {
    console.error('[xpay查单] 查询失败:', order.id, err.message);
    return 'pending';
  }

  if (remote && xpayClient.isPaidStatus(remote.status) && deliverOrder(order)) {
    console.log('[xpay查单] 已补发货:', order.id, '微信订单状态:', remote.status);
    return 'delivered';
  }
  return 'pending';
}

// 发货内容：宝石充值 → 入账并写明细；会员 → 开通会员（时长按订单记录的会员周期）
function deliver(order) {
  const user = db.get('SELECT * FROM users WHERE id = ?', [order.userId]);
  if (!user) {
    console.error('[xpay发货] 用户不存在', order.userId, order.id);
    return;
  }
  if (order.type === 'fortune') {
    const amount = Math.floor(Number(order.fortuneAmount)) || 0;
    if (amount > 0) {
      require('./fortuneLedger').record(user.id, 'income', '宝石充值+' + amount, amount, 'recharge', order.id);
      console.log('宝石充值成功:', user.id, '宝石:', amount, '订单:', order.id);
    }
    return;
  }
  const membershipService = require('./membership');
  const vipExpireTime = membershipService.grantVip(user.id, { period: membershipService.normalizePeriod(order.vipPeriod) });
  console.log('虚拟支付开通会员成功:', user.id, '过期时间:', vipExpireTime);
}

/**
 * 扫描一轮待支付订单
 * @returns {Promise<{scanned:number, delivered:number}>}
 */
async function runOnce() {
  const orders = db.query(
    `SELECT * FROM orders WHERE status = 0 AND createTime >= datetime('now', '-${MAX_AGE_HOURS} hours') ORDER BY createTime DESC LIMIT ${BATCH_LIMIT}`
  );
  let delivered = 0;
  for (const order of orders) {
    try {
      if (await reconcileOrder(order) === 'delivered') delivered++;
    } catch (err) {
      console.error('[xpay查单] 处理订单异常:', order.id, err.message);
    }
  }
  if (orders.length) {
    console.log(`[xpay查单] 本轮扫描 ${orders.length} 单，补发货 ${delivered} 单`);
  }
  return { scanned: orders.length, delivered };
}

function startXpayReconcileScheduler() {
  if (timer) return;
  // 启动 30 秒后先跑一轮，之后每 5 分钟一次
  setTimeout(() => { runOnce().catch(err => console.error('[xpay查单] 定时任务异常:', err.message)); }, 30 * 1000);
  timer = setInterval(() => { runOnce().catch(err => console.error('[xpay查单] 定时任务异常:', err.message)); }, INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  console.log('[xpay查单] 主动查单补发定时任务已启动（每 5 分钟）');
}

function stopXpayReconcileScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { deliverOrder, reconcileOrder, runOnce, startXpayReconcileScheduler, stopXpayReconcileScheduler, INTERVAL_MS, BATCH_LIMIT, MAX_AGE_HOURS };
