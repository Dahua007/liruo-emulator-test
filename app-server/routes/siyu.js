const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { run, get, query } = require('../config/db');
const { checkTextContent } = require('../utils/security');
const { parseBeijing } = require('../utils/beijingTime');
const fortuneTask = require('../services/fortuneTask');

// 严重程度白名单与排序权重（严重优先展示）
const SEVERITY = ['severe', 'moderate', 'mild'];
const SEVERITY_RANK = { severe: 0, moderate: 1, mild: 2 };

function normalizeSeverity(s) {
  return SEVERITY.includes(s) ? s : 'mild';
}

// 心情标签白名单
const MOODS = ['happy', 'sad', 'calm'];

// 心情为空时返回 null（由前端按严重程度归类），不在服务端擅自指定
function normalizeMood(m) {
  return MOODS.includes(m) ? m : null;
}

// 北京墙上时间相差的完整天数
function diffDays(startStr, endStr) {
  const a = parseBeijing(startStr);
  const b = parseBeijing(endStr);
  if (isNaN(a.getTime()) || isNaN(b.getTime())) return 0;
  return Math.max(0, Math.floor((b.getTime() - a.getTime()) / 86400000));
}

function formatTime(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 组装给前端的单条视图
function decorate(item, nowIso) {
  const endRef = item.status === 'resolved' ? (item.resolveTime || item.updateTime) : nowIso;
  const days = diffDays(item.createTime, endRef);
  return {
    ...item,
    severityText: item.severity === 'severe' ? '严重' : item.severity === 'moderate' ? '适中' : '轻微',
    mood: item.mood || '',
    insight: item.insight || '',
    createTimeText: formatTime(item.createTime),
    resolveTimeText: formatTime(item.resolveTime),
    days
  };
}

// 非会员每天可添加的私语条数（会员不限）
const DAILY_LIMIT_NORMAL = 1;

// 北京时间当天的起始时间（UTC）
function beijingDayStart() {
  const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  return new Date(day + 'T00:00:00+08:00').toISOString();
}

// 今天（北京时间）已添加的私语条数
function countToday(userId) {
  const row = get('SELECT COUNT(*) as count FROM siyu WHERE userId = ? AND createTime >= ?', [userId, beijingDayStart()]);
  return row ? row.count : 0;
}

// 获取私语列表（未释通 / 已释通 + 统计）
router.get('/list', auth, (req, res) => {
  const userId = req.user.id;
  const nowIso = new Date().toISOString();
  const isVip = !!(req.user && req.user.isVip);

  const rows = query(`SELECT * FROM siyu WHERE userId = ?`, [userId]);

  const active = rows
    .filter(r => r.status !== 'resolved')
    .map(r => decorate(r, nowIso))
    .sort((a, b) => {
      const w = (SEVERITY_RANK[a.severity] ?? 2) - (SEVERITY_RANK[b.severity] ?? 2);
      if (w !== 0) return w;
      return String(b.createTime).localeCompare(String(a.createTime));
    });

  const resolved = rows
    .filter(r => r.status === 'resolved')
    .map(r => decorate(r, nowIso))
    .sort((a, b) => String(b.resolveTime || '').localeCompare(String(a.resolveTime || '')));

  const stats = {
    total: active.length,
    severe: active.filter(r => r.severity === 'severe').length,
    moderate: active.filter(r => r.severity === 'moderate').length,
    mild: active.filter(r => r.severity === 'mild').length,
    resolvedTotal: resolved.length
  };

  res.json({
    code: 200,
    data: { active, resolved, stats, isVip, todayCount: countToday(userId), dailyLimit: isVip ? 0 : DAILY_LIMIT_NORMAL }
  });
});

// 新增私语
router.post('/create', auth, async (req, res) => {
  const userId = req.user.id;
  let { title, content, severity } = req.body;

  title = (title || '').trim();
  content = (content || '').trim();
  if (!title) return res.json({ code: 400, message: '请输入心事标题' });
  if (title.length > 30) return res.json({ code: 400, message: '标题不超过30字' });
  if (content.length > 500) return res.json({ code: 400, message: '内容不超过500字' });

  // 非会员每天只能添加一条
  if (!(req.user && req.user.isVip) && countToday(userId) >= DAILY_LIMIT_NORMAL) {
    return res.json({ code: 403, message: '非会员每日仅可添加一条私语，开通会员不限次数' });
  }

  // 内容安全检测（论坛场景）
  const check = await checkTextContent(`${title} ${content}`, { userId: req.user.id, scene: 3 });
  if (!check.pass) return res.json({ code: 400, message: check.message || '内容不符，请重新编辑' });

  const sev = normalizeSeverity(severity);
  const mood = normalizeMood(req.body.mood);
  const now = new Date().toISOString();
  const result = run(`
    INSERT INTO siyu (userId, title, content, severity, mood, status, createTime, updateTime)
    VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
  `, [userId, title, content, sev, mood, now, now]);

  // 宝石任务「记录私语」：保存成功后发放一次宝石（每日一次）
  const fortune = fortuneTask.grant(userId, 'siyu');

  res.json({ code: 200, message: '已记下', data: Object.assign({ id: result.lastInsertRowid }, fortune) });
});

// 编辑私语（仅未释通可改）
router.post('/update', auth, async (req, res) => {
  const userId = req.user.id;
  let { id, title, content, severity } = req.body;
  if (!id) return res.json({ code: 400, message: '缺少记录ID' });

  title = (title || '').trim();
  content = (content || '').trim();
  if (!title) return res.json({ code: 400, message: '请输入心事标题' });
  if (title.length > 30) return res.json({ code: 400, message: '标题不超过30字' });
  if (content.length > 500) return res.json({ code: 400, message: '内容不超过500字' });

  const exist = get('SELECT * FROM siyu WHERE id = ? AND userId = ?', [id, userId]);
  if (!exist) return res.json({ code: 404, message: '记录不存在' });
  if (exist.status === 'resolved') return res.json({ code: 400, message: '已释通的私语不可编辑' });

  const check = await checkTextContent(`${title} ${content}`, { userId, scene: 3 });
  if (!check.pass) return res.json({ code: 400, message: check.message || '内容不符，请重新编辑' });

  const sev = normalizeSeverity(severity);
  // 未传心情时保持原值，不覆盖
  const moodSql = req.body.mood === undefined ? '' : ', mood = ?';
  const moodParams = req.body.mood === undefined ? [] : [normalizeMood(req.body.mood)];
  const now = new Date().toISOString();
  run(`UPDATE siyu SET title = ?, content = ?, severity = ?${moodSql}, updateTime = ? WHERE id = ? AND userId = ?`,
    [title, content, sev, ...moodParams, now, id, userId]);

  res.json({ code: 200, message: '保存成功' });
});

// 记心得（开心的事可沉淀一句心得；已释然的记录同样可以记）
router.post('/insight', auth, async (req, res) => {
  const userId = req.user.id;
  const { id } = req.body;
  let insight = (req.body.insight || '').trim();
  if (!id) return res.json({ code: 400, message: '缺少记录ID' });
  if (!insight) return res.json({ code: 400, message: '请写下一点此刻心得' });
  if (insight.length > 200) return res.json({ code: 400, message: '心得不超过200字' });

  const exist = get('SELECT * FROM siyu WHERE id = ? AND userId = ?', [id, userId]);
  if (!exist) return res.json({ code: 404, message: '记录不存在' });

  const check = await checkTextContent(insight, { userId, scene: 3 });
  if (!check.pass) return res.json({ code: 400, message: check.message || '内容不符，请重新编辑' });

  const now = new Date().toISOString();
  run('UPDATE siyu SET insight = ?, updateTime = ? WHERE id = ? AND userId = ?',
    [insight, now, id, userId]);

  res.json({ code: 200, message: '心得已珍藏' });
});

// 释通（未释通 -> 已释通；幂等：重复调用直接返回成功）
router.post('/resolve', auth, async (req, res) => {
  const userId = req.user.id;
  const { id } = req.body;
  let reason = (req.body.reason || '').trim();
  if (!id) return res.json({ code: 400, message: '缺少记录ID' });
  if (reason.length > 200) return res.json({ code: 400, message: '释通理由不超过200字' });

  const exist = get('SELECT * FROM siyu WHERE id = ? AND userId = ?', [id, userId]);
  if (!exist) return res.json({ code: 404, message: '记录不存在' });

  // 已释通：幂等返回，不报错
  if (exist.status === 'resolved') {
    return res.json({ code: 200, message: '该心事已释通' });
  }

  if (reason) {
    const check = await checkTextContent(reason, { userId, scene: 3 });
    if (!check.pass) return res.json({ code: 400, message: check.message || '内容不符，请重新编辑' });
  }

  const now = new Date().toISOString();
  run(`UPDATE siyu SET status = 'resolved', resolveReason = ?, resolveTime = ?, updateTime = ? WHERE id = ? AND userId = ?`,
    [reason, now, now, id, userId]);

  res.json({ code: 200, message: '心事已释然' });
});

// 删除（两种状态都可删）
router.post('/delete', auth, (req, res) => {
  const userId = req.user.id;
  const { id } = req.body;
  if (!id) return res.json({ code: 400, message: '缺少记录ID' });
  run(`DELETE FROM siyu WHERE id = ? AND userId = ?`, [id, userId]);
  res.json({ code: 200, message: '已删除' });
});

// 详情（归属校验）
router.get('/detail/:id', auth, (req, res) => {
  const userId = req.user.id;
  const id = parseInt(req.params.id);
  const item = get('SELECT * FROM siyu WHERE id = ? AND userId = ?', [id, userId]);
  if (!item) return res.json({ code: 404, message: '记录不存在' });
  res.json({ code: 200, data: decorate(item, new Date().toISOString()) });
});

module.exports = router;
