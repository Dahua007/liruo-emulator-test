const express = require('express');
const router = express.Router();
const axios = require('axios');
const crypto = require('crypto');
const { auth } = require('../middleware/auth');
const db = require('../config/db');
const membershipService = require('../services/membership');

// ==================== 工具函数 ====================

// 生成随机字符串
function generateNonceStr() {
  return Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
}

// 生成签名（MD5）
function generateSign(params, key) {
  const sortedKeys = Object.keys(params).sort();
  let signStr = '';
  sortedKeys.forEach(k => {
    if (params[k] !== '' && params[k] !== undefined && params[k] !== null && k !== 'sign') {
      signStr += k + '=' + params[k] + '&';
    }
  });
  signStr += 'key=' + key;
  return crypto.createHash('md5').update(signStr).digest('hex').toUpperCase();
}

// 从XML中提取字段值（处理CDATA）
function getXmlValue(xml, key) {
  const match = xml.match(new RegExp(`<${key}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${key}>`));
  return match ? match[1].trim() : '';
}

// XML转对象（处理CDATA）
function xmlToObj(xml) {
  const obj = {};
  // 先去掉根节点<xml>，只解析里面的子节点
  const contentMatch = xml.match(/<xml>([\s\S]*?)<\/xml>/);
  const content = contentMatch ? contentMatch[1] : xml;
  
  const regex = /<([a-zA-Z0-9_]+)>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/\1>/g;
  let match;
  while ((match = regex.exec(content)) !== null) {
    obj[match[1]] = match[2].trim();
  }
  return obj;
}

// 对象转XML
function objToXml(obj) {
  let xml = '<xml>';
  Object.keys(obj).forEach(key => {
    xml += `<${key}><![CDATA[${obj[key]}]]></${key}>`;
  });
  xml += '</xml>';
  return xml;
}

// ==================== 接口 ====================

/**
 * 创建订单
 */
router.post('/create', auth, async (req, res) => {
  try {
    const { type = 'vip_year' } = req.body;
    const userId = req.user.id;

    // 获取所选会员等级的价格（系统配置：最多 4 个等级；不传 levelId 取第一个）
    const member = membershipService.memberConfig(req.body.levelId);
    const price = member.price; // 单位：元

    // 查询用户
    const user = db.get('SELECT * FROM users WHERE id = ?', [userId]);
    if (!user) {
      return res.status(400).json({ code: 400, message: '用户不存在' });
    }

    // 检查是否已经是会员
    if (user.isVip) {
      return res.status(400).json({ code: 400, message: '您已经是会员了' });
    }

    // 生成订单号
    const orderNo = 'VIP' + Date.now() + Math.random().toString(36).substring(2, 6).toUpperCase();

    // 获取客户端IP
    const clientIp = req.ip || req.connection.remoteAddress || '127.0.0.1';
    const ip = clientIp.includes('::ffff:') ? clientIp.replace('::ffff:', '') : clientIp;

    // 统一下单参数
    const params = {
      appid: process.env.WECHAT_APPID,
      mch_id: process.env.WECHAT_MCH_ID,
      nonce_str: generateNonceStr(),
      body: '禅林会员-年卡',
      out_trade_no: orderNo,
      total_fee: Math.floor(price * 100), // 单位：分
      spbill_create_ip: ip,
      notify_url: process.env.WECHAT_NOTIFY_URL,
      trade_type: 'JSAPI',
      openid: user.openid,
    };

    // 生成签名
    params.sign = generateSign(params, process.env.WECHAT_API_KEY);

    // 调用微信统一下单接口
    const xmlData = objToXml(params);
    const response = await axios.post('https://api.mch.weixin.qq.com/pay/unifiedorder', xmlData, {
      headers: { 'Content-Type': 'text/xml' },
      timeout: 10000
    });

    const xml = response.data;
    const returnCode = getXmlValue(xml, 'return_code');
    const returnMsg = getXmlValue(xml, 'return_msg');
    const resultCode = getXmlValue(xml, 'result_code');
    const errCodeDes = getXmlValue(xml, 'err_code_des');
    const prepayId = getXmlValue(xml, 'prepay_id');

    if (returnCode !== 'SUCCESS') {
      console.error('统一下单失败(return):', returnMsg, xml);
      return res.status(500).json({ code: 500, message: returnMsg || '下单失败' });
    }

    if (resultCode !== 'SUCCESS') {
      console.error('统一下单失败(result):', errCodeDes, xml);
      return res.status(500).json({ code: 500, message: errCodeDes || '下单失败' });
    }

    // 保存订单（状态：0=待支付）
    db.run(`INSERT INTO orders (id, userId, nickname, type, price, status, createTime, vipName, vipPeriod) 
            VALUES (?, ?, ?, ?, ?, 0, datetime('now'), ?, ?)`,
      [orderNo, userId, user.nickname, type, price, member.name, member.period]);

    // 生成前端支付参数
    const payParams = {
      appId: process.env.WECHAT_APPID,
      timeStamp: Math.floor(Date.now() / 1000).toString(),
      nonceStr: generateNonceStr(),
      package: `prepay_id=${prepayId}`,
      signType: 'MD5',
    };

    payParams.paySign = generateSign(payParams, process.env.WECHAT_API_KEY);

    res.json({
      code: 200,
      message: '下单成功',
      data: {
        orderNo,
        payParams,
        price
      }
    });

  } catch (err) {
    console.error('创建订单失败:', err);
    res.status(500).json({ code: 500, message: '服务器错误' });
  }
});

/**
 * 支付回调（微信服务器调用）
 */
router.post('/notify', express.text({ type: ['text/xml', 'application/xml', '*/xml'] }), async (req, res) => {
  try {
    const xml = req.body;
    console.log('收到支付回调XML:', xml);

    // 解析XML
    const result = xmlToObj(xml);
    console.log('回调解析结果:', result);

    // 验证签名
    const sign = result.sign;
    const signParams = { ...result };
    delete signParams.sign;
    const verifySign = generateSign(signParams, process.env.WECHAT_API_KEY);

    console.log('回调签名验证:', { 收到的签名: sign, 计算的签名: verifySign, 是否一致: sign === verifySign });

    if (sign !== verifySign) {
      console.error('签名验证失败');
      return res.send(objToXml({ return_code: 'FAIL', return_msg: '签名验证失败' }));
    }

    // 支付成功
    if (result.return_code === 'SUCCESS' && result.result_code === 'SUCCESS') {
      const orderNo = result.out_trade_no;
      const transactionId = result.transaction_id;
      
      console.log('支付成功，订单号:', orderNo, '微信订单号:', transactionId);

      // 查询订单
      const order = db.get('SELECT * FROM orders WHERE id = ?', [orderNo]);
      
      if (!order) {
        console.error('订单不存在:', orderNo);
        return res.send(objToXml({ return_code: 'SUCCESS', return_msg: 'OK' }));
      }

      console.log('找到订单:', order);

      // 只有待支付状态的订单才处理（幂等性）
      if (order.status === 0) {
        // 更新订单状态：1=已支付
        db.run(`UPDATE orders SET status = 1, payTime = datetime('now') WHERE id = ?`, [orderNo]);
        console.log('订单状态已更新为已支付');

        // 开通会员（时长按系统配置的会员周期）
        const user = db.get('SELECT * FROM users WHERE id = ?', [order.userId]);
        if (user) {
          const vipExpireTime = membershipService.grantVip(user.id, { period: membershipService.normalizePeriod(order.vipPeriod) });
          
          console.log('会员开通成功:', user.id, '过期时间:', vipExpireTime);
        } else {
          console.error('用户不存在:', order.userId);
        }
      } else {
        console.log('订单已处理过，跳过:', order.status);
      }
    } else {
      console.log('支付失败:', { return_code: result.return_code, result_code: result.result_code });
    }

    // 返回成功给微信（必须返回，不然微信会一直重试）
    res.send(objToXml({ return_code: 'SUCCESS', return_msg: 'OK' }));

  } catch (err) {
    console.error('支付回调错误:', err);
    res.send(objToXml({ return_code: 'FAIL', return_msg: '服务器错误' }));
  }
});

/**
 * 查询订单状态（调用微信官方接口，兜底用）
 */
router.get('/query/:orderNo', auth, async (req, res) => {
  try {
    const { orderNo } = req.params;
    const userId = req.user.id;

    // 先查本地订单
    const order = db.get('SELECT * FROM orders WHERE id = ? AND userId = ?', [orderNo, userId]);
    
    if (!order) {
      return res.status(400).json({ code: 400, message: '订单不存在' });
    }

    // 如果已经是已支付状态，直接返回
    if (order.status === 1) {
      return res.json({ code: 200, data: order });
    }

    // 调用微信接口查真实订单状态
    const params = {
      appid: process.env.WECHAT_APPID,
      mch_id: process.env.WECHAT_MCH_ID,
      out_trade_no: orderNo,
      nonce_str: generateNonceStr(),
    };
    params.sign = generateSign(params, process.env.WECHAT_API_KEY);

    const xmlData = objToXml(params);
    const response = await axios.post('https://api.mch.weixin.qq.com/pay/orderquery', xmlData, {
      headers: { 'Content-Type': 'text/xml' },
      timeout: 10000
    });

    const xml = response.data;
    const returnCode = getXmlValue(xml, 'return_code');
    const resultCode = getXmlValue(xml, 'result_code');
    const tradeState = getXmlValue(xml, 'trade_state');

    console.log('查询微信订单:', { orderNo, returnCode, resultCode, tradeState });

    if (returnCode !== 'SUCCESS' || resultCode !== 'SUCCESS') {
      // 查询失败，返回本地状态
      return res.json({ code: 200, data: order });
    }

    // 微信端显示支付成功
    if (tradeState === 'SUCCESS') {
      // 更新本地订单状态
      db.run(`UPDATE orders SET status = 1, payTime = datetime('now') WHERE id = ?`, [orderNo]);
      order.status = 1;
      order.payTime = new Date().toISOString();

      // 开通会员
      const user = db.get('SELECT * FROM users WHERE id = ?', [userId]);
      if (user && !user.isVip) {
        const vipExpireTime = membershipService.grantVip(userId, { period: membershipService.normalizePeriod(order.vipPeriod) });
        console.log('主动查询确认支付成功，开通会员:', userId, '过期时间:', vipExpireTime);
      }
    }

    res.json({ code: 200, data: order });
  } catch (err) {
    console.error('查询订单失败:', err);
    res.status(500).json({ code: 500, message: '服务器错误' });
  }
});

/**
 * 本地模拟支付（仅开发联调用）：生产环境默认关闭，必须在 .env 显式配置 ALLOW_MOCK_PAY=1 才可调用，
 * 否则任意登录用户可以不付款直接开通会员
 */
router.post('/mockPay', auth, async (req, res) => {
  try {
    if (process.env.ALLOW_MOCK_PAY !== '1') {
      return res.status(403).json({ code: 403, message: '该接口仅限开发环境使用' });
    }
    const { orderNo } = req.body;
    const userId = req.user.id;

    const order = db.get('SELECT * FROM orders WHERE id = ? AND userId = ?', [orderNo, userId]);
    if (!order) {
      return res.status(400).json({ code: 400, message: '订单不存在' });
    }

    if (order.status !== 0) {
      return res.status(400).json({ code: 400, message: '订单状态不正确' });
    }

    // 模拟支付成功
    db.run(`UPDATE orders SET status = 1, payTime = datetime('now') WHERE id = ?`, [orderNo]);

    // 开通会员（时长按系统配置的会员周期）
    const vipExpireTime = membershipService.grantVip(userId, { period: membershipService.normalizePeriod(order.vipPeriod) });
    console.log('模拟支付开通会员:', userId, '过期时间:', vipExpireTime);

    res.json({
      code: 200,
      message: '模拟支付成功'
    });
  } catch (err) {
    console.error('模拟支付失败:', err);
    res.status(500).json({ code: 500, message: '服务器错误' });
  }
});

module.exports = router;