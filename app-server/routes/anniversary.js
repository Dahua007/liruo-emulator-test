const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { run, get, query } = require('../config/db');
const { calculateNextRemind } = require('../services/reminderScheduler');
const { beijingNowStr } = require('../utils/beijingTime');

// 获取纪念日列表（待办和历史）
router.get('/list', auth, (req, res) => {
  const userId = req.user.id;
  // 库中 remindTime 为北京墙上时间字符串，比较时必须用同样格式，避免8小时时区偏差
  const now = beijingNowStr();

  // 1. 一次性提醒：已过期且（未订阅 或 已发送过）→ 移入历史
  //    （已订阅但尚未发送的留给定时任务处理，保证通知能发出）
  run(`
    UPDATE anniversaries SET status = 'history'
    WHERE userId = ? AND status = 'pending' AND cycle = 'once'
      AND remindTime <= ?
      AND (subscribed = 0 OR notified = 1)
  `, [userId, now]);

  // 2. 周期性提醒：已过期但定时任务未推进的兜底处理
  //    - 未订阅：无法发送，直接推进到下一次时间，保留在待办等用户重新订阅
  //    - 已发送(notified=1)的遗留数据：推进到下一次时间
  const staleCyclic = query(`
    SELECT * FROM anniversaries
    WHERE userId = ? AND status = 'pending' AND cycle != 'once' AND remindTime <= ?
      AND (subscribed = 0 OR notified = 1)
  `, [userId, now]);
  staleCyclic.forEach(item => {
    let nextTime = calculateNextRemind(item.remindTime, item.cycle);
    // 若下一次时间仍在过去（用户长期未进入），循环推进到未来
    while (nextTime && nextTime <= now) {
      nextTime = calculateNextRemind(nextTime, item.cycle);
    }
    if (nextTime) {
      run(`UPDATE anniversaries SET remindTime = ?, notified = 0, updateTime = ? WHERE id = ?`,
        [nextTime, now, item.id]);
    } else {
      run(`UPDATE anniversaries SET status = 'history', updateTime = ? WHERE id = ?`, [now, item.id]);
    }
  });

  // 待办：status=pending（含已订阅但尚未发送的到期提醒）
  const pending = query(`
    SELECT * FROM anniversaries
    WHERE userId = ? AND status = 'pending'
    ORDER BY remindTime ASC
  `, [userId]);

  // 历史：status=history
  const history = query(`
    SELECT * FROM anniversaries
    WHERE userId = ? AND status = 'history'
    ORDER BY remindTime DESC
  `, [userId]);

  // 检查待办中哪些需要重新订阅（周期性提醒发送后需要重新授权）
  const needResubscribe = pending.some(a => a.subscribed === 0);

  res.json({
    code: 200,
    data: {
      pending: pending.map(a => ({
        ...a,
        remindTimeText: formatDate(a.remindTime)
      })),
      history: history.map(a => ({
        ...a,
        remindTimeText: formatDate(a.remindTime)
      })),
      needResubscribe
    }
  });
});

// 新增纪念日
router.post('/create', auth, (req, res) => {
  const userId = req.user.id;
  const { title, content, calendarType, remindTime, cycle, subscribed } = req.body;

  if (!title || !title.trim()) {
    return res.json({ code: 400, message: '请输入标题' });
  }
  if (!remindTime) {
    return res.json({ code: 400, message: '请选择提醒时间' });
  }

  const useCycle = cycle || 'once';
  const now = new Date().toISOString();
  const nowBj = beijingNowStr();

  // 创建时时间已过期的处理：
  // - 一次性提醒：直接归入历史，不发送通知
  // - 周期性提醒：自动推进到下一个未来的提醒时间，保留在待办
  let status = 'pending';
  let finalRemindTime = remindTime;
  let notified = 0;
  if (remindTime <= nowBj) {
    if (useCycle === 'once') {
      status = 'history';
      notified = 1;
    } else {
      let next = calculateNextRemind(remindTime, useCycle);
      while (next && next <= nowBj) {
        next = calculateNextRemind(next, useCycle);
      }
      if (next) {
        finalRemindTime = next;
      } else {
        status = 'history';
        notified = 1;
      }
    }
  }

  const result = run(`
    INSERT INTO anniversaries (userId, title, content, calendarType, remindTime, cycle, status, notified, subscribed, createTime, updateTime)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [userId, title.trim(), content || '', calendarType || 'solar', finalRemindTime, useCycle, status, notified, subscribed ? 1 : 0, now, now]);

  res.json({
    code: 200,
    message: status === 'history' ? '提醒时间已过，已归入历史' : '创建成功',
    data: { id: result.lastInsertRowid, status, remindTime: finalRemindTime }
  });
});

// 编辑更新纪念日
router.post('/update', auth, (req, res) => {
  const userId = req.user.id;
  const { id, title, calendarType, remindTime, cycle } = req.body;

  if (!id) {
    return res.json({ code: 400, message: '缺少记录ID' });
  }
  if (!title || !title.trim()) {
    return res.json({ code: 400, message: '请输入标题' });
  }
  if (!remindTime) {
    return res.json({ code: 400, message: '请选择提醒时间' });
  }

  const exist = get('SELECT * FROM anniversaries WHERE id = ? AND userId = ?', [id, userId]);
  if (!exist) {
    return res.json({ code: 404, message: '记录不存在' });
  }

  const useCycle = cycle || 'once';
  const now = new Date().toISOString();
  const nowBj = beijingNowStr();

  // 编辑后的时间若已过期：一次性→直接归入历史不发送；周期性→推进到下一个未来时间
  let status = 'pending';
  let finalRemindTime = remindTime;
  let notified = 0;
  if (remindTime <= nowBj) {
    if (useCycle === 'once') {
      status = 'history';
      notified = 1;
    } else {
      let next = calculateNextRemind(remindTime, useCycle);
      while (next && next <= nowBj) {
        next = calculateNextRemind(next, useCycle);
      }
      if (next) {
        finalRemindTime = next;
      } else {
        status = 'history';
        notified = 1;
      }
    }
  }

  // 编辑后重置发送状态，保证新时间能正常触发；保持原有订阅状态
  run(`
    UPDATE anniversaries
    SET title = ?, calendarType = ?, remindTime = ?, cycle = ?, status = ?, notified = ?, updateTime = ?
    WHERE id = ? AND userId = ?
  `, [title.trim(), calendarType || 'solar', finalRemindTime, useCycle, status, notified, now, id, userId]);

  res.json({
    code: 200,
    message: status === 'history' ? '提醒时间已过，已归入历史' : '保存成功',
    data: { status, remindTime: finalRemindTime }
  });
});

// 重新订阅（用户再次授权后调用，为所有待办且未订阅的提醒续期）
router.post('/resubscribe', auth, (req, res) => {
  const userId = req.user.id;
  const { ids } = req.body; // 可选：指定要续期的提醒ID列表

  if (Array.isArray(ids) && ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',');
    run(`UPDATE anniversaries SET subscribed = 1 WHERE id IN (${placeholders}) AND userId = ? AND status = 'pending'`, [...ids, userId]);
  } else {
    // 为所有待办且未订阅的提醒续期
    run(`UPDATE anniversaries SET subscribed = 1 WHERE userId = ? AND status = 'pending' AND subscribed = 0`, [userId]);
  }

  res.json({ code: 200, message: '订阅成功' });
});

// 删除纪念日（支持批量）
router.post('/delete', auth, (req, res) => {
  const userId = req.user.id;
  const { ids } = req.body;

  if (!Array.isArray(ids) || ids.length === 0) {
    return res.json({ code: 400, message: '请选择要删除的项' });
  }

  const placeholders = ids.map(() => '?').join(',');
  run(`DELETE FROM anniversaries WHERE id IN (${placeholders}) AND userId = ?`, [...ids, userId]);

  res.json({ code: 200, message: '删除成功' });
});

// 获取纪念日详情
router.get('/detail/:id', auth, (req, res) => {
  const userId = req.user.id;
  const id = parseInt(req.params.id);
  const item = get('SELECT * FROM anniversaries WHERE id = ? AND userId = ?', [id, userId]);

  if (!item) {
    return res.json({ code: 404, message: '记录不存在' });
  }

  res.json({ code: 200, data: item });
});

function formatDate(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${h}:${min}`;
}

module.exports = router;
