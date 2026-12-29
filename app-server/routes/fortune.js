const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const fortuneTask = require('../services/fortuneTask');
const fortuneLedger = require('../services/fortuneLedger');
const fortuneRecharge = require('../services/fortuneRecharge');

// 今日宝石任务状态、累计任务宝石与现有宝石
// 会员打开时若今天的会员每日宝石还没发放，先补发（每天 0 点另有定时发放）
router.get('/tasks', auth, (req, res) => {
  fortuneLedger.grantVipDaily(req.user.id, req.user.isVip);
  const data = fortuneTask.status(req.user.id, req.user.isVip);
  res.json({ code: 200, data });
});

// 小程序主动上报的任务（目前只有「查阅佛历」），每日限次
router.post('/report', auth, (req, res) => {
  const key = (req.body && req.body.key) || '';
  if (fortuneTask.CLIENT_REPORT_KEYS.indexOf(key) === -1) {
    return res.status(400).json({ code: 400, message: '不支持的任务类型' });
  }
  const result = fortuneTask.grant(req.user.id, key);
  res.json({ code: 200, data: Object.assign({ taskKey: key, granted: result.fortuneReward > 0 }, result) });
});

// 宝石收支明细：type 为 income（收入）或 expense（支出），按页返回，时间由近到远
// 同时返回 earned（累计获得）与 spent（累计支出）
router.get('/ledger', auth, (req, res) => {
  const type = String(req.query.type || 'income');
  if (type !== 'income' && type !== 'expense') {
    return res.status(400).json({ code: 400, message: '明细类型不正确' });
  }
  fortuneLedger.grantVipDaily(req.user.id, req.user.isVip);
  const data = fortuneLedger.list(req.user.id, type, req.query.page, req.query.pageSize);
  res.json({ code: 200, data });
});

// 宝石充值页数据：1 元兑换比例（后台「首页配置」）与固定档位
router.get('/recharge', (req, res) => {
  res.json({ code: 200, data: fortuneRecharge.options() });
});

module.exports = router;
