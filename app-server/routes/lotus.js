const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { run, query, get, getConfig, setConfig } = require('../config/db');
const fortuneTask = require('../services/fortuneTask');
const membershipService = require('../services/membership');

// 获取今天日期字符串（东八区）
function getTodayStr() {
  const now = new Date();
  const utc = now.getTime() + now.getTimezoneOffset() * 60000;
  const cn = new Date(utc + 8 * 3600000);
  const year = cn.getFullYear();
  const month = String(cn.getMonth() + 1).padStart(2, '0');
  const day = String(cn.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// 任务奖励配置
const TASK_REWARDS = {
  sign: 20,
  worship: 5,
  oil: 10,
  book: 5,
  sleep: 10,
  monument: 50,
  release: 10
};

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
}

// 读取归一化莲池配置：stages[i] = 第 i+1 阶段【内】需要消耗的仙露（各阶段独立，不要求递增）
function getLotusConfig() {
  const defaultStages = [100, 300, 600, 1000, 1500];
  const c = getConfig('lotusConfig') || {};
  const stages = defaultStages.map((d, i) => {
    const n = Array.isArray(c.stages) ? Number(c.stages[i]) : NaN;
    return Number.isFinite(n) && n > 0 ? n : d;
  });
  return {
    stages,
    dewPerTime: num(c.dewPerTime, 5),
    dailyWaterLimit: num(c.dailyWaterLimit, 30),
    // 养成有效期（天），0 或非正数表示不限制
    validDays: Number(c.validDays) > 0 ? Number(c.validDays) : 0
  };
}

// 从开始日期到今天（东八区）经过的整天数
function elapsedDays(startDate) {
  if (!startDate) return 0;
  const today = getTodayStr();
  const a = new Date(startDate + 'T00:00:00+08:00').getTime();
  const b = new Date(today + 'T00:00:00+08:00').getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.floor((b - a) / 86400000);
}

// 各阶段累计完成线（前缀和）：ends[i] = 浇完第 i+1 阶段时的累计消耗总量
function getStageEnds(stages) {
  const ends = [];
  let sum = 0;
  (stages || []).forEach(v => { sum += Number(v) || 0; ends.push(sum); });
  return ends;
}

// 阶段独立模型：进入新阶段后该阶段进度从0开始；达到总和才养成成功
function calcStage(total, stages) {
  const last = stages.length - 1;
  total = Number(total) || 0;
  const ends = getStageEnds(stages);
  let passed = 0;
  for (let i = 0; i < ends.length; i++) {
    if (total >= ends[i]) passed = i + 1;
  }
  const completedAll = passed >= ends.length;
  const stage = completedAll ? last : passed;
  const stageStart = stage === 0 ? 0 : ends[stage - 1];
  const stageEnd = ends[stage];
  let pct = stageEnd > stageStart ? ((total - stageStart) / (stageEnd - stageStart)) * 100 : 100;
  pct = Math.max(0, Math.min(100, pct));
  return { stage, stageStart, stageEnd, stageProgress: pct, completed: total >= ends[last] };
}

// 获取莲池配置
router.get('/config', auth, (req, res) => {
  res.json({ code: 200, data: getLotusConfig() });
});

// 获取用户莲池状态
router.get('/status', auth, (req, res) => {
  const userId = req.user.id;
  const today = getTodayStr();
  const config = getLotusConfig();

  // 今日记录
  let daily = get('SELECT * FROM lotus_daily WHERE userId = ? AND date = ?', [userId, today]);
  if (!daily) {
    daily = { dew: 0, waterCount: 0, signDone: 0, worshipCount: 0, oilCount: 0, bookDone: 0, sleepDone: 0, monumentDone: 0, releaseCount: 0 };
  }

  // 当前养成记录（进行中）
  let record = get('SELECT * FROM lotus_records WHERE userId = ? AND status = ? ORDER BY id DESC LIMIT 1', [userId, 'growing']);

  // 有效期判定：进行中的记录一旦超过有效期即判失败（真正养成成功会置为completed，不会停留在此），并自动开启新周期
  let expired = false;
  if (record && config.validDays > 0 && elapsedDays(record.startDate) >= config.validDays) {
    const now0 = new Date().toISOString();
    run("UPDATE lotus_records SET status = 'failed', endDate = ?, updateTime = ? WHERE id = ?", [now0, now0, record.id]);
    const nr = run(`
      INSERT INTO lotus_records (userId, totalDew, status, startDate, createTime, updateTime)
      VALUES (?, 0, 'growing', ?, ?, ?)
    `, [userId, today, now0, now0]);
    record = get('SELECT * FROM lotus_records WHERE id = ?', [nr.lastInsertRowid]);
    expired = true;
  }

  // 如果没有进行中的记录，自动创建一个
  if (!record) {
    const now = new Date().toISOString();
    const result = run(`
      INSERT INTO lotus_records (userId, totalDew, status, startDate, createTime, updateTime)
      VALUES (?, 0, 'growing', ?, ?, ?)
    `, [userId, today, now, now]);
    record = get('SELECT * FROM lotus_records WHERE id = ?', [result.lastInsertRowid]);
  }

  // 计算阶段（阶段独立/前缀和模型，与菩提树一致）
  const sr = calcStage(record.totalDew, config.stages);
  const stage = sr.stage;
  const stageStart = sr.stageStart;
  const stageEnd = sr.stageEnd;
  const stageProgress = sr.stageProgress;

  // 检查丰碑任务是否已完成（永久）
  const monumentCount = get('SELECT COUNT(*) as cnt FROM monuments WHERE userId = ?', [userId]);
  const monumentDone = monumentCount && monumentCount.cnt > 0 ? 1 : 0;

  // 签到与首页同源：若首页已签到但莲池仙露未领，则在此自动补发一次（幂等）
  if (req.user.lastSignDate === today && !daily.signDone) {
    run('INSERT OR IGNORE INTO lotus_daily (userId, date, dew, waterCount, signDone, worshipCount, oilCount, bookDone, sleepDone, monumentDone, releaseCount) VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0)', [userId, today]);
    run('UPDATE lotus_daily SET signDone = 1, dew = dew + ? WHERE userId = ? AND date = ?', [TASK_REWARDS.sign, userId, today]);
    daily = get('SELECT * FROM lotus_daily WHERE userId = ? AND date = ?', [userId, today]) || daily;
  }

  // 今日释归次数（来自放生记录）
  const releaseRow = get('SELECT COALESCE(count,0) AS cnt FROM release_records WHERE userId = ? AND date = ?', [userId, today]);
  const releaseCountToday = releaseRow ? (releaseRow.cnt || 0) : 0;

  res.json({
    code: 200,
    data: {
      todayDew: daily.dew || 0,
      todayWaterCount: daily.waterCount || 0,
      dailyLimit: config.dailyWaterLimit,
      dewPerTime: config.dewPerTime,
      stages: config.stages,
      validDays: config.validDays,
      // 剩余可滋养天数 = 有效期 - 已进行天数（开始当天为第1天，显示满额天数）；0表示不限期
      remainDays: config.validDays > 0
        ? Math.max(config.validDays - elapsedDays(record.startDate), 0)
        : 0,
      // 是否本次进入刚好判定为养成失败（前端弹失败提示，后端已自动开启新周期）
      expired,
      record: {
        id: record.id,
        totalDew: record.totalDew,
        stage,
        stageProgress: Math.round(stageProgress * 100) / 100,
        stageStart,
        stageEnd,
        startDate: record.startDate || (record.createTime ? record.createTime.slice(0, 10) : ''),
        status: record.status
      },
      tasks: {
        // 签到状态与首页同源：users.lastSignDate === 今日
        signDone: req.user.lastSignDate === today,
        signClaimed: !!daily.signDone, // 仙露是否已领取（仅控制奖励，不代表签到状态）
        worshipCount: daily.worshipCount || 0,
        oilCount: daily.oilCount || 0,
        bookDone: !!daily.bookDone,
        sleepDone: !!daily.sleepDone,
        monumentDone: !!monumentDone,
        releaseCount: releaseCountToday,
        releaseLimit: 9
      }
    }
  });
});

// 浇水（滋养莲花）
router.post('/water', auth, (req, res) => {
  const userId = req.user.id;
  const today = getTodayStr();
  const now = new Date().toISOString();
  const config = getLotusConfig();
  const totalRequired = getStageEnds(config.stages).pop(); // 总需仙露 = 各阶段独立需量之和

  const record = get('SELECT * FROM lotus_records WHERE userId = ? AND status = ? ORDER BY id DESC LIMIT 1', [userId, 'growing']);
  if (!record) {
    return res.json({ code: 400, message: '请先进入莲池页面' });
  }

  // 检查是否已养成成功
  if (Number(record.totalDew) >= totalRequired) {
    return res.json({ code: 400, message: '本期已养成成功，请开始新周期' });
  }

  // 有效期保护：超期未养成则本期失败并自动开启新周期
  if (config.validDays > 0 && elapsedDays(record.startDate) >= config.validDays) {
    run("UPDATE lotus_records SET status = 'failed', endDate = ?, updateTime = ? WHERE id = ?", [now, now, record.id]);
    run(`INSERT INTO lotus_records (userId, totalDew, status, startDate, createTime, updateTime)
      VALUES (?, 0, 'growing', ?, ?, ?)`, [userId, today, now, now]);
    return res.json({ code: 400, expired: true, validDays: config.validDays, message: '养成已超期，已重新开始' });
  }

  // 获取今日记录
  let daily = get('SELECT * FROM lotus_daily WHERE userId = ? AND date = ?', [userId, today]);
  if (!daily) {
    run('INSERT INTO lotus_daily (userId, date, dew, waterCount) VALUES (?, ?, 0, 0)', [userId, today]);
    daily = { dew: 0, waterCount: 0 };
  }

  // 检查每日浇水次数上限
  if (daily.waterCount >= config.dailyWaterLimit) {
    return res.json({ code: 400, message: '今日滋养已圆满，明日再来哦' });
  }

  // 检查仙露是否足够
  if (daily.dew < config.dewPerTime) {
    return res.json({ code: 400, message: '仙露不够了，去完成任务获取吧' });
  }

  // 扣除仙露，增加浇水次数
  const newDew = daily.dew - config.dewPerTime;
  const newCount = daily.waterCount + 1;
  run('UPDATE lotus_daily SET dew = ?, waterCount = ? WHERE userId = ? AND date = ?', [newDew, newCount, userId, today]);

  // 增加养成进度（强制Number，避免字符串拼接）
  const beforeTotal = Number(record.totalDew) || 0;
  const perTime = config.dewPerTime;
  const newTotal = beforeTotal + perTime;
  const completed = newTotal >= totalRequired;
  console.log(`[lotus/water] userId=${userId} 浇水前累计=${beforeTotal} 单次=${perTime} 浇水后=${newTotal} 总需=${totalRequired} completed=${completed}`);
  run('UPDATE lotus_records SET totalDew = ?, updateTime = ? WHERE id = ?', [newTotal, now, record.id]);

  // 计算阶段（阶段独立/前缀和模型，与菩提树一致）
  const wr = calcStage(newTotal, config.stages);
  const stage = wr.stage;
  const stageStart = wr.stageStart;
  const stageEnd = wr.stageEnd;
  const stageProgress = wr.stageProgress;

  let rewardInfo = null;

  // 养成成功，发放会员奖励（幂等：检查status是否仍为growing）
  if (completed && record.status === 'growing') {
    const user = get('SELECT * FROM users WHERE id = ?', [userId]);
    if (user) {
      // 会员奖励时长按系统配置的会员周期；仍是会员时从现有到期时间之后顺延
      const newExpireTime = membershipService.grantVip(userId, { period: membershipService.memberConfig().period, extend: true });

      // 更新养成记录状态
      run(`UPDATE lotus_records SET status = 'completed', endDate = ?, rewardTime = ?, updateTime = ? WHERE id = ?`,
        [now, now, now, record.id]);

      rewardInfo = {
        vipExpireTime: newExpireTime
      };
    }
  }

  res.json({
    code: 200,
    message: completed ? '养成成功' : '滋养成功',
    data: {
      todayDew: newDew,
      todayWaterCount: newCount,
      totalDew: newTotal,
      beforeTotal,
      dewPerTime: perTime,
      finalThreshold: totalRequired,
      stage,
      stageProgress: Math.round(stageProgress * 100) / 100,
      completed,
      rewardInfo
    }
  });
});

// 开始新周期
router.post('/new-cycle', auth, (req, res) => {
  const userId = req.user.id;
  const today = getTodayStr();
  const now = new Date().toISOString();
  const config = getLotusConfig();
  const maxThreshold = getStageEnds(config.stages).pop();

  // 检查是否有已完成的记录
  const lastRecord = get('SELECT * FROM lotus_records WHERE userId = ? ORDER BY id DESC LIMIT 1', [userId]);
  if (lastRecord && lastRecord.status === 'growing' && lastRecord.totalDew < maxThreshold) {
    return res.json({ code: 400, message: '当前周期尚未完成' });
  }

  const result = run(`
    INSERT INTO lotus_records (userId, totalDew, status, startDate, createTime, updateTime)
    VALUES (?, 0, 'growing', ?, ?, ?)
  `, [userId, today, now, now]);

  res.json({ code: 200, message: '新周期已开始', data: { id: result.lastInsertRowid } });
});

// 养成日志：当前用户全部莲池养成记录（倒序）
router.get('/logs', auth, (req, res) => {
  const userId = req.user.id;
  const config = getLotusConfig();
  const records = query('SELECT * FROM lotus_records WHERE userId = ? ORDER BY id DESC', [userId]);

  const stageNames = ['莲子', '枝叶', '花苞', '开花', '莲蓬'];
  const list = records.map(r => {
    const sr = calcStage(r.totalDew, config.stages);
    const isFailed = r.status === 'failed';
    const isDone = r.status === 'completed' || (!isFailed && sr.completed);
    const statusText = isFailed ? '养成失败' : (isDone ? '养成成功' : '滋养中');
    return {
      id: r.id,
      status: r.status,
      statusText,
      startDate: r.startDate || (r.createTime ? r.createTime.slice(0, 10) : ''),
      endDate: r.endDate ? r.endDate.slice(0, 10) : '',
      rewardTime: r.rewardTime || '',
      totalDew: r.totalDew || 0,
      stageText: isFailed ? '养成失败' : (isDone ? '已完成' : `${stageNames[sr.stage]} ${Math.round(sr.stageProgress)}%`)
    };
  });

  res.json({ code: 200, data: list });
});

// 完成任务获取仙露
router.post('/task', auth, (req, res) => {
  const userId = req.user.id;
  const { taskType } = req.body;
  const today = getTodayStr();
  const now = new Date().toISOString();

  if (!TASK_REWARDS[taskType]) {
    return res.json({ code: 400, message: '未知任务类型' });
  }

  const reward = TASK_REWARDS[taskType];

  // 获取或创建今日记录
  let daily = get('SELECT * FROM lotus_daily WHERE userId = ? AND date = ?', [userId, today]);
  if (!daily) {
    run('INSERT INTO lotus_daily (userId, date, dew, waterCount, signDone, worshipCount, oilCount, bookDone, sleepDone, monumentDone) VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0, 0)', [userId, today]);
    daily = { dew: 0, signDone: 0, worshipCount: 0, oilCount: 0, bookDone: 0, sleepDone: 0, monumentDone: 0 };
  }

  let alreadyDone = false;
  let rewardAmount = reward;
  // 宝石任务：签到、安寝在今日首次完成时发放宝石
  let fortune = null;

  switch (taskType) {
    case 'sign': {
      // 签到与首页同源（users.lastSignDate）：未签到则在此一并完成签到，已签到则直接发仙露
      const user = get('SELECT * FROM users WHERE id = ?', [userId]);
      if (!user) {
        return res.json({ code: 400, message: '用户不存在' });
      }
      if (user.lastSignDate !== today) {
        const d = new Date();
        const yd = new Date(d);
        yd.setDate(yd.getDate() - 1);
        const yesterday = `${yd.getFullYear()}-${String(yd.getMonth() + 1).padStart(2, '0')}-${String(yd.getDate()).padStart(2, '0')}`;
        const continuous = user.lastSignDate === yesterday ? (Number(user.continuousSignDays) || 0) + 1 : 1;
        run('UPDATE users SET continuousSignDays = ?, lastSignDate = ? WHERE id = ?', [continuous, today, userId]);
        fortune = fortuneTask.grant(userId, 'signin');
      }
      if (daily.signDone) {
        alreadyDone = true;
        rewardAmount = 0;
      } else {
        run('UPDATE lotus_daily SET signDone = 1, dew = dew + ? WHERE userId = ? AND date = ?', [reward, userId, today]);
      }
      break;
    }
    case 'worship': {
      // 礼佛：每日仅首次完成发放一次，之后置为已完成
      if (daily.worshipCount > 0) {
        alreadyDone = true; rewardAmount = 0; break;
      }
      const worshipRecord = get(`SELECT COUNT(*) as cnt FROM user_records WHERE userId = ? AND type = 'worship' AND date = ?`, [userId, today]);
      if (!worshipRecord || worshipRecord.cnt <= 0) {
        return res.json({ code: 400, message: '请先完成礼佛' });
      }
      run('UPDATE lotus_daily SET worshipCount = 1, dew = dew + ? WHERE userId = ? AND date = ?', [reward, userId, today]);
      break;
    }
    case 'oil': {
      // 添油：每日仅首次完成发放一次，之后置为已完成
      if (daily.oilCount > 0) {
        alreadyDone = true; rewardAmount = 0; break;
      }
      const oilRecord = get(`SELECT COUNT(*) as cnt FROM user_records WHERE userId = ? AND type = 'addOil' AND date = ?`, [userId, today]);
      if (!oilRecord || oilRecord.cnt <= 0) {
        return res.json({ code: 400, message: '请先完成明灯' });
      }
      run('UPDATE lotus_daily SET oilCount = 1, dew = dew + ? WHERE userId = ? AND date = ?', [reward, userId, today]);
      break;
    }
    case 'book': {
      // 古籍：每日一次
      if (daily.bookDone) {
        alreadyDone = true;
        rewardAmount = 0;
      } else {
        run('UPDATE lotus_daily SET bookDone = 1, dew = dew + ? WHERE userId = ? AND date = ?', [reward, userId, today]);
      }
      break;
    }
    case 'sleep': {
      // 安寝：每日一次
      if (daily.sleepDone) {
        alreadyDone = true;
        rewardAmount = 0;
      } else {
        run('UPDATE lotus_daily SET sleepDone = 1, dew = dew + ? WHERE userId = ? AND date = ?', [reward, userId, today]);
        fortune = fortuneTask.grant(userId, 'sleep');
      }
      break;
    }
    case 'monument': {
      // 丰碑：永久一次，验证是否有纪念卡
      const monumentCount = get('SELECT COUNT(*) as cnt FROM monuments WHERE userId = ?', [userId]);
      if (!monumentCount || monumentCount.cnt <= 0) {
        return res.json({ code: 400, message: '请先添加纪念卡' });
      }
      if (daily.monumentDone) {
        alreadyDone = true;
        rewardAmount = 0;
      } else {
        run('UPDATE lotus_daily SET monumentDone = 1, dew = dew + ? WHERE userId = ? AND date = ?', [reward, userId, today]);
      }
      break;
    }
    case 'release': {
      // 每日释归：仅首次放生后发放一次，之后置为已完成
      if ((daily.releaseCount || 0) > 0) {
        alreadyDone = true; rewardAmount = 0; break;
      }
      const rel = get('SELECT COALESCE(count,0) AS cnt FROM release_records WHERE userId = ? AND date = ?', [userId, today]);
      const realCount = rel ? (rel.cnt || 0) : 0;
      if (realCount <= 0) {
        return res.json({ code: 400, message: '请先完成释归' });
      }
      run('UPDATE lotus_daily SET releaseCount = 1, dew = dew + ? WHERE userId = ? AND date = ?', [reward, userId, today]);
      break;
    }
  }

  if (alreadyDone) {
    // 今日已领过：返回200、奖励0，避免前端弹出“今日已领取该奖励”
    const curDaily = get('SELECT * FROM lotus_daily WHERE userId = ? AND date = ?', [userId, today]);
    return res.json({
      code: 200,
      message: '',
      data: { taskType, reward: 0, alreadyClaimed: true, totalDew: curDaily ? curDaily.dew : 0 }
    });
  }

  // 获取最新仙露数
  const updatedDaily = get('SELECT * FROM lotus_daily WHERE userId = ? AND date = ?', [userId, today]);

  res.json({
    code: 200,
    message: `获得${rewardAmount}g仙露`,
    data: Object.assign({
      taskType,
      reward: rewardAmount,
      totalDew: updatedDaily.dew
    }, fortune || {})
  });
});

module.exports = router;
