const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { run, get, getConfig } = require('../config/db');
const fortuneTask = require('../services/fortuneTask');

// 北京日期字符串 YYYY-MM-DD（用于"今日"判定，0点自然重置）
function getTodayStr() {
  const now = new Date();
  const utc = now.getTime() + now.getTimezoneOffset() * 60000;
  const cn = new Date(utc + 8 * 3600000);
  return `${cn.getFullYear()}-${String(cn.getMonth() + 1).padStart(2, '0')}-${String(cn.getDate()).padStart(2, '0')}`;
}

// 累计释归总数 = 所有日期行 count 之和（永久累加，不依赖某一行的 totalCount）
function getGrandTotal(userId) {
  const row = get('SELECT COALESCE(SUM(count), 0) AS total FROM release_records WHERE userId = ?', [userId]);
  return row ? (row.total || 0) : 0;
}

// 获取释归配置和状态
router.get('/status', auth, (req, res) => {
  const config = getConfig('releaseConfig') || { dailyLimit: 9, animals: [] };
  const dailyLimit = Number(config.dailyLimit) > 0 ? Number(config.dailyLimit) : 9;
  const userId = req.user.id;
  const today = getTodayStr();

  // 今日次数：只取当天行，跨天即新行，0点自动从0开始
  const todayRow = get('SELECT * FROM release_records WHERE userId = ? AND date = ?', [userId, today]);
  const todayCount = todayRow ? (todayRow.count || 0) : 0;

  // 累计总数：历史所有天的次数之和，永久累加
  const totalCount = getGrandTotal(userId);

  res.json({
    code: 200,
    data: {
      dailyLimit,
      todayCount,
      totalCount,
      animals: config.animals || []
    }
  });
});

// 释归一次
router.post('/do', auth, (req, res) => {
  const userId = req.user.id;
  const today = getTodayStr();
  const config = getConfig('releaseConfig') || { dailyLimit: 9 };
  const dailyLimit = Number(config.dailyLimit) > 0 ? Number(config.dailyLimit) : 9;

  let record = get('SELECT * FROM release_records WHERE userId = ? AND date = ?', [userId, today]);
  if (!record) {
    // 新的一天：当天行从 0 开始（历史行保留，用于累计求和）
    run('INSERT INTO release_records (userId, date, count, totalCount) VALUES (?, ?, 0, 0)', [userId, today]);
    record = { count: 0, totalCount: 0 };
  }

  // 非会员每日仅可释归1次，第2次引导开通会员；会员以上台配置上限为准
  if (!req.user.isVip && (record.count || 0) >= 1) {
    return res.json({ code: 403, message: '非会员每日可释归1次，开通会员使用全部功能', needVip: true, limitType: 'release' });
  }

  // 当日上限取后台配置
  if ((record.count || 0) >= dailyLimit) {
    return res.json({ code: 400, message: '今日功德已圆满，明日再来' });
  }

  const newCount = (record.count || 0) + 1;
  // totalCount 仅做冗余记录（=截至当天的累计），权威累计以 SUM(count) 为准
  const grandBefore = getGrandTotal(userId);
  const newTotal = grandBefore + 1;
  run('UPDATE release_records SET count = ?, totalCount = ? WHERE userId = ? AND date = ?',
    [newCount, newTotal, userId, today]);

  // 宝石任务「释归云放生」：每释归一次发放 1 宝石（每日最多 9 次）
  const fortune = fortuneTask.grant(userId, 'release');

  res.json({
    code: 200,
    message: '释归成功，功德无量',
    data: Object.assign({
      todayCount: newCount,
      totalCount: newTotal
    }, fortune)
  });
});

module.exports = router;
