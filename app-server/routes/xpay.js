// 虚拟支付（小程序 xpay）：下单签名、发货推送回调（验签 + 幂等发货）、订单查询（本地 + 主动向微信查单补发）
const express = require('express');
const router = express.Router();
const db = require('../config/db');
const membershipService = require('../services/membership');
const fortuneRecharge = require('../services/fortuneRecharge');
const xpayClient = require('../services/xpayClient');
const { deliverOrder, reconcileOrder } = require('../services/xpayReconcile');
const { auth } = require('../middleware/auth');

// ==================== 接口 ====================

/**
 * 获取支付参数
 * query.type     fortune = 宝石充值；其他 = 会员
 * query.levelId  会员等级 ID（不传取第一个）
 * query.price    宝石充值金额（元）
 */
router.get('/payParams', auth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { type = 'vip_year' } = req.query;

    const user = db.get('SELECT * FROM users WHERE id = ?', [userId]);
    if (!user) {
      return res.status(400).json({ code: 400, message: '用户不存在' });
    }

    let fortuneAmount = 0;
    let productId = '';
    let price = 0;
    let priceFen = 0;
    let buyQuantity = 1;
    let member = null;
    if (type === 'fortune') {
      // 宝石充值：按「1 元道具 × 数量」支付，到账宝石 = 金额 × 兑换比例
      price = fortuneRecharge.normalizePrice(req.query.price);
      if (!price) {
        return res.status(400).json({ code: 400, message: '充值金额不正确' });
      }
      fortuneAmount = fortuneRecharge.amountFor(price);
      if (!(fortuneAmount > 0)) {
        return res.status(400).json({ code: 400, message: '充值配置异常，请联系客服' });
      }
      productId = fortuneRecharge.PRODUCT_ID;
      priceFen = 100;
      buyQuantity = price;
    } else {
      // 获取所选会员等级的价格（系统配置：最多 4 个等级；不传 levelId 取第一个）
      member = membershipService.memberConfig(req.query.levelId);
      price = member.price; // 单位：元
      priceFen = Math.round(price * 100); // 单位：分（必须四舍五入，27.3*100=2729.9999 用 floor 会少 1 分导致 GOODS-PRICE-INVALID）
      productId = member.xpayProductId;
      // 检查是否已经是正式会员
      if (user.vipType === 2) {
        return res.status(400).json({ code: 400, message: '您已经是会员了' });
      }
    }

    // 检查session_key
    if (!user.sessionKey) {
      return res.status(400).json({ code: 400, message: '登录态已过期，请重新登录' });
    }

    const cfg = xpayClient.config();
    const outTradeNo = xpayClient.generateOrderNo(userId);

    // 保存订单（状态：0=待支付）
    db.run(`INSERT INTO orders (id, userId, nickname, type, price, status, createTime, vipName, vipPeriod, fortuneAmount)
            VALUES (?, ?, ?, ?, ?, 0, datetime('now'), ?, ?, ?)`,
      [outTradeNo, userId, user.nickname, type, price, member ? member.name : null, member ? member.period : null, fortuneAmount]);

    // 生成签名
    const { signData, paySig, signature } = xpayClient.buildPaySign({
      productId,
      goodsPrice: priceFen,
      buyQuantity,
      outTradeNo,
      attach: { userId, type },
      sessionKey: user.sessionKey
    });

    res.json({
      code: 200,
      data: {
        orderNo: outTradeNo,
        price,
        fortuneAmount: fortuneAmount || undefined,
        mode: 'short_series_goods', // 道具直购模式
        env: cfg.env,
        signData,
        paySig,
        signature,
      }
    });

  } catch (err) {
    console.error('获取支付参数失败:', err);
    res.status(500).json({ code: 500, message: err && /配置缺失/.test(err.message) ? err.message : '服务器错误' });
  }
});

/**
 * 消息推送验证（配置的时候用，GET 请求）
 * 微信在「发货推送配置」点「模拟推送」时会发 GET 请求，需校验签名并原样返回 echostr
 */
router.get('/notify', (req, res) => {
  console.log('=== 收到虚拟支付消息推送验证请求 ===');
  const q = req.query || {};
  const echostr = q.echostr || q.echoStr || q.echostring || '';
  try {
    const cfg = xpayClient.config();
    if (!xpayClient.checkSignature(cfg.notifyToken, q.timestamp || q.msg_timestamp, q.nonce, q.signature || q.msg_signature)) {
      console.error('推送验证失败：签名不正确，请确认 .env 的 XPAY_NOTIFY_TOKEN 与后台填写的一致');
      res.set('Content-Type', 'text/plain');
      return res.status(403).send('forbidden');
    }
    console.log('推送验证通过，返回 echostr');
    res.set('Content-Type', 'text/plain');
    res.status(200).send(echostr || 'success');
  } catch (err) {
    console.error('推送验证异常:', err.message);
    res.set('Content-Type', 'text/plain');
    res.status(500).send('error');
  }
});

/**
 * 支付回调（虚拟支付发货推送 xpay_goods_deliver_notify）
 * 先验签（Token 签名，安全模式再解密），再幂等发货；必须返回 ErrCode 0，否则微信会重试
 */
router.post('/notify', express.text({ type: ['application/json', 'text/json', 'text/plain', 'application/xml', 'text/xml'] }), async (req, res) => {
  try {
    let body;
    try {
      body = xpayClient.parseNotifyBody(req.body, req.query);
    } catch (e) {
      console.error('发货推送验签 / 解析失败:', e.message, '原始内容:', req.body);
      // 验签失败不发货；返回成功避免微信反复重放无效请求
      return res.json({ ErrCode: 0, ErrMsg: 'success' });
    }

    console.log('收到虚拟支付回调:', JSON.stringify(body));

    // 只处理道具发货通知
    if (body.Event !== 'xpay_goods_deliver_notify') {
      return res.json({ ErrCode: 0, ErrMsg: 'success' });
    }

    // 兼容多种字段名格式（大驼峰、小驼峰、下划线）
    const outTradeNo = body.OutTradeNo || body.outTradeNo || body.out_trade_no;
    if (!outTradeNo) {
      console.error('发货推送缺少订单号:', JSON.stringify(body));
      return res.json({ ErrCode: 0, ErrMsg: 'success' });
    }

    const order = db.get('SELECT * FROM orders WHERE id = ?', [outTradeNo]);
    if (!order) {
      console.error('订单不存在:', outTradeNo);
      return res.json({ ErrCode: 0, ErrMsg: 'success' });
    }

    // 付款用户必须与下单用户一致
    const openid = (body.OpenId || body.openid || body.openid || '');
    if (openid) {
      const owner = db.get('SELECT openid FROM users WHERE id = ?', [order.userId]);
      if (owner && owner.openid && owner.openid !== openid) {
        console.error('发货推送用户与订单用户不一致:', outTradeNo, openid);
        return res.json({ ErrCode: -1, ErrMsg: 'user mismatch' });
      }
    }

    if (deliverOrder(order)) {
      console.log('虚拟支付订单已发货:', outTradeNo);
    } else {
      console.log('虚拟支付订单已处理过，跳过:', outTradeNo);
    }

    // 返回成功给微信（必须返回，不然微信会一直重试）
    res.json({ ErrCode: 0, ErrMsg: 'success' });

  } catch (err) {
    console.error('虚拟支付回调错误:', err);
    res.json({ ErrCode: -1, ErrMsg: '服务器错误' });
  }
});

/**
 * 用户取消支付：把该订单标记为已关闭（status 3），不再参与查单补发；
 * 用户再次发起支付会生成新订单，互不影响
 */
router.post('/cancel/:orderNo', auth, (req, res) => {
  try {
    const { orderNo } = req.params;
    const result = db.run(`UPDATE orders SET status = 3 WHERE id = ? AND userId = ? AND status = 0`, [orderNo, req.user.id]);
    res.json({ code: 200, data: { closed: !!(result && result.changes) } });
  } catch (err) {
    console.error('关闭订单失败:', err);
    res.status(500).json({ code: 500, message: '服务器错误' });
  }
});

/**
 * 查询订单状态：本地已支付直接返回；本地待支付时主动向微信查单，已支付则补发货
 */
router.get('/query/:orderNo', auth, async (req, res) => {
  try {
    const { orderNo } = req.params;
    const userId = req.user.id;

    let order = db.get('SELECT * FROM orders WHERE id = ? AND userId = ?', [orderNo, userId]);
    if (!order) {
      return res.status(400).json({ code: 400, message: '订单不存在' });
    }

    if (Number(order.status) === 0) {
      // 本地仍是待支付：主动向微信查单，已支付则补发货
      await reconcileOrder(order);
      order = db.get('SELECT * FROM orders WHERE id = ?', [orderNo]);
    }

    res.json({ code: 200, data: order });
  } catch (err) {
    console.error('查询订单失败:', err);
    res.status(500).json({ code: 500, message: '服务器错误' });
  }
});

module.exports = router;
