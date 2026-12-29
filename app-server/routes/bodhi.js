const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { run, query, get, getConfig, setConfig } = require('../config/db');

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

// 数值归一化：配置可能被后台存成字符串/空值，统一转为正整数，非法时用默认值
function num(v, defaultVal) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : defaultVal;
}

// 根据累计水量计算当前阶段
// 语义（阶段独立）：stages[i] 是“第 i+1 阶段内”还需要浇的水量；
// 浇完该阶段需要的累计量 = 前面所有阶段 + 本阶段（前缀和 ends[i]）。
// 例：stages=[20,40,80,500,1000]，单次20g：
//   累计20g发芽达成；累计60g抽枝达成；累计140g成型达成；累计640g开花达成；累计1640g结果、养成成功。
function getStageEnds(stages) {
  const ends = [];
  let sum = 0;
  (stages || []).forEach(v => { sum += Number(v) || 0; ends.push(sum); });
  return ends;
}

function calcStage(total, stages) {
  const last = stages.length - 1;
  total = Number(total) || 0;
  const ends = getStageEnds(stages);
  // 已完整跨过的阶段数
  let passed = 0;
  for (let i = 0; i < ends.length; i++) {
    if (total >= ends[i]) passed = i + 1;
  }
  const completedAll = passed >= ends.length;
  const stage = completedAll ? last : passed; // 当前所处阶段 0..4
  const start = stage === 0 ? 0 : ends[stage - 1];
  const end = ends[stage];
  const raw = end > start ? ((total - start) / (end - start)) * 100 : 100;
  const stageProgress = Math.max(0, Math.min(100, Math.round(raw * 100) / 100));
  return { stage, stageStart: start, stageEnd: end, stageProgress, completed: total >= ends[last] };
}

// 读取归一化后的菩提树配置
function getBodhiConfig() {
  const defaultStages = [100, 300, 600, 1000, 1500];
  const c = getConfig('bodhiConfig') || {};
  // 每个阶段独立需水量按位兜底：任一位非法（非正数）则该位回落到默认值
  const stages = defaultStages.map((d, i) => {
    const n = Array.isArray(c.stages) ? Number(c.stages[i]) : NaN;
    return Number.isFinite(n) && n > 0 ? n : d;
  });
  return {
    stages,
    waterPerTime: num(c.waterPerTime, 20),
    dailyWaterLimit: num(c.dailyWaterLimit, 33),
    // 养成有效期（天），0 或非正数表示不限制
    validDays: Number(c.validDays) > 0 ? Number(c.validDays) : 0,
    rewards: Array.isArray(c.rewards) ? c.rewards : []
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

// 获取菩提树配置
router.get('/config', auth, (req, res) => {
  res.json({ code: 200, data: getBodhiConfig() });
});

// 获取用户菩提树状态
router.get('/status', auth, (req, res) => {
  const userId = req.user.id;
  const today = getTodayStr();
  const config = getBodhiConfig();

  // 今日水量
  let daily = get('SELECT * FROM bodhi_daily WHERE userId = ? AND date = ?', [userId, today]);
  if (!daily) {
    daily = { water: 0, waterCount: 0 };
  }

  // 当前进行中的养成记录
  let record = get('SELECT * FROM bodhi_records WHERE userId = ? AND status = ? ORDER BY id DESC LIMIT 1', [userId, 'growing']);

  // 有效期判定：进行中的记录一旦超过有效期即判失败（真正成功会转为success，不会停留在此）
  let expired = false;
  if (record && config.validDays > 0 && elapsedDays(record.startDate) >= config.validDays) {
    run("UPDATE bodhi_records SET status = 'failed', updateTime = ? WHERE id = ?", [new Date().toISOString(), record.id]);
    expired = true;
    record = null;
  }

  // 计算当前阶段（统一走 calcStage）
  let stage = 0;
  let stageProgress = 0;
  let stageStart = 0;
  let stageEnd = config.stages[0];
  let reachedFinal = false;
  if (record) {
    const r = calcStage(record.totalWater, config.stages);
    stage = r.stage;
    stageProgress = r.stageProgress;
    stageStart = r.stageStart;
    stageEnd = r.stageEnd;
    reachedFinal = r.completed;
  }

  res.json({
    code: 200,
    data: {
      todayWater: daily.water || 0,
      todayWaterCount: daily.waterCount || 0,
      dailyLimit: config.dailyWaterLimit,
      waterPerTime: config.waterPerTime,
      stages: config.stages,
      validDays: config.validDays,
      // 剩余可养成天数 = 有效期 - 已进行天数（开始当天为第1天，显示满额天数）；未开始时显示满额；0表示不限期
      remainDays: config.validDays > 0
        ? (record ? Math.max(config.validDays - elapsedDays(record.startDate), 0) : config.validDays)
        : 0,
      // 是否本次进入刚好判定为养成失败（前端据此弹失败提示）
      expired,
      // 仅标记“已达最终阈值、待填写地址”，是否完成只可能由 /water 浇水推进产生
      needAddress: !!(record && record.status === 'growing' && reachedFinal),
      record: record ? {
        id: record.id,
        rewardName: record.rewardName,
        rewardImage: record.rewardImage,
        totalWater: record.totalWater,
        stage: stage,
        stageProgress: Math.round(stageProgress * 100) / 100,
        stageStart,
        stageEnd,
        startDate: record.startDate,
        status: record.status
      } : null
    }
  });
});

// 开始养成（选择奖励）
router.post('/start', auth, (req, res) => {
  const userId = req.user.id;
  const { rewardId } = req.body;

  if (!rewardId) {
    return res.json({ code: 400, message: '请选择奖励' });
  }

  // 检查是否有进行中的养成
  const existing = get('SELECT * FROM bodhi_records WHERE userId = ? AND status = ?', [userId, 'growing']);
  if (existing) {
    return res.json({ code: 400, message: '已有进行中的养成' });
  }

  const config = getConfig('bodhiConfig') || { rewards: [] };
  const reward = config.rewards.find(r => r.id === rewardId);
  if (!reward || !reward.enabled) {
    return res.json({ code: 400, message: '奖励不存在或已下架' });
  }
  if (reward.stock <= 0) {
    return res.json({ code: 400, message: '该奖励已兑完' });
  }

  const now = new Date().toISOString();
  const today = getTodayStr();

  const result = run(`
    INSERT INTO bodhi_records (userId, rewardId, rewardName, rewardImage, status, totalWater, startDate, createTime, updateTime)
    VALUES (?, ?, ?, ?, 'growing', 0, ?, ?, ?)
  `, [userId, rewardId, reward.name, reward.image, today, now, now]);

  // 选择奖励开始养成即扣减库存（后台实时更新），最低为0
  const rewards = (Array.isArray(config.rewards) ? config.rewards : []).map(r => {
    if (r.id === rewardId) return { ...r, stock: Math.max(0, Number(r.stock || 0) - 1) };
    return r;
  });
  setConfig('bodhiConfig', { ...config, rewards });

  res.json({ code: 200, message: '开始养成', data: { id: result.lastInsertRowid } });
});

// 浇水
router.post('/water', auth, (req, res) => {
  const userId = req.user.id;
  const today = getTodayStr();
  const now = new Date().toISOString();
  const config = getBodhiConfig();

  // 检查是否有进行中的养成
  const record = get('SELECT * FROM bodhi_records WHERE userId = ? AND status = ?', [userId, 'growing']);
  if (!record) {
    return res.json({ code: 400, message: '请先选择奖励开始养成' });
  }

  // 检查是否已养成成功（总需水量 = 5个阶段独立需水量之和）
  const totalRequired = getStageEnds(config.stages).pop();
  if (Number(record.totalWater) >= totalRequired) {
    return res.json({ code: 400, message: '请先填写收货地址' });
  }

  // 有效期保护：超期未养成则判失败，需重新选择奖励开始
  if (config.validDays > 0 && elapsedDays(record.startDate) >= config.validDays) {
    run("UPDATE bodhi_records SET status = 'failed', updateTime = ? WHERE id = ?", [now, record.id]);
    return res.json({ code: 400, expired: true, validDays: config.validDays, message: '养成已超期，请重新开始' });
  }

  // 获取今日水量
  let daily = get('SELECT * FROM bodhi_daily WHERE userId = ? AND date = ?', [userId, today]);
  if (!daily) {
    run('INSERT INTO bodhi_daily (userId, date, water, waterCount) VALUES (?, ?, 0, 0)', [userId, today]);
    daily = { water: 0, waterCount: 0 };
  }

  // 检查每日浇水次数上限
  if (daily.waterCount >= config.dailyWaterLimit) {
    return res.json({ code: 400, message: '今日浇水已到上限，明日再来哦' });
  }

  // 检查水量是否足够（提示带真实数值，便于排查配置问题）
  if (daily.water < config.waterPerTime) {
    return res.json({ code: 400, message: `水量不够了（当前${daily.water}g，单次需${config.waterPerTime}g），请到福德敲击木鱼获取吧` });
  }

  // 扣除水量，增加浇水次数
  const newWater = daily.water - config.waterPerTime;
  const newCount = daily.waterCount + 1;
  run('UPDATE bodhi_daily SET water = ?, waterCount = ? WHERE userId = ? AND date = ?', [newWater, newCount, userId, today]);

  // 增加养成进度（数值强制转Number，避免字符串拼接导致进度异常）
  const beforeTotal = Number(record.totalWater) || 0;
  const perTime = config.waterPerTime;
  const finalThreshold = totalRequired; // 总需水量 = 各阶段独立需水量之和
  const newTotal = beforeTotal + perTime;
  const completed = newTotal >= finalThreshold;
  // 判定留痕：出现“浇一次就完成”时，日志可直接看到浇水前累计、单次量、最终阈值
  console.log(`[bodhi/water] userId=${userId} 浇水前累计=${beforeTotal} 单次=${perTime} 浇水后=${newTotal} 最终阈值=${finalThreshold} completed=${completed}`);
  run('UPDATE bodhi_records SET totalWater = ?, updateTime = ? WHERE id = ?', [newTotal, now, record.id]);

  // 如果完成，扣减库存
  if (completed) {
    const bodhiConfig = getConfig('bodhiConfig');
    if (bodhiConfig && Array.isArray(bodhiConfig.rewards)) {
      const reward = bodhiConfig.rewards.find(r => r.id === record.rewardId);
      if (reward && reward.stock > 0) {
        reward.stock -= 1;
        setConfig('bodhiConfig', bodhiConfig);
      }
    }
  }

  // 计算阶段（统一走 calcStage）
  const { stage, stageStart, stageEnd, stageProgress } = calcStage(newTotal, config.stages);

  res.json({
    code: 200,
    message: completed ? '养成成功' : '浇水成功',
    data: {
      todayWater: newWater,
      todayWaterCount: newCount,
      totalWater: newTotal,
      beforeTotal,
      waterPerTime: perTime,
      finalThreshold,
      stage,
      stageProgress: Math.round(stageProgress * 100) / 100,
      completed
    }
  });
});

// 提交地址
router.post('/address', auth, (req, res) => {
  try {
    const userId = req.user.id;
    const { name, phone, region, address } = req.body;

    if (!name || !phone || !region || !address) {
      return res.json({ code: 400, message: '请填写完整地址信息' });
    }
    if (!/^1[3-9]\d{9}$/.test(String(phone).trim())) {
      return res.json({ code: 400, message: '手机号格式不正确' });
    }

    const record = get('SELECT * FROM bodhi_records WHERE userId = ? AND status = ?', [userId, 'growing']);
    if (!record) {
      return res.json({ code: 400, message: '没有进行中的养成' });
    }

    const config = getBodhiConfig();
    const totalRequired = getStageEnds(config.stages).pop();
    if (Number(record.totalWater) < totalRequired) {
      return res.json({ code: 400, message: '尚未养成成功' });
    }

    const now = new Date().toISOString();
    run(`
      UPDATE bodhi_records
      SET status = 'success', receiverName = ?, receiverPhone = ?, receiverRegion = ?, receiverAddress = ?, endDate = ?, updateTime = ?
      WHERE id = ?
    `, [String(name).trim(), String(phone).trim(), String(region), String(address), now, now, record.id]);

    res.json({ code: 200, message: '提交成功' });
  } catch (e) {
    console.error('[bodhi/address] 提交地址失败:', e);
    res.json({ code: 500, message: '提交失败：' + (e && e.message ? e.message : '服务器错误') });
  }
});

// 敲击木鱼获得水量（每次+1g）
router.post('/add-water', auth, (req, res) => {
  const userId = req.user.id;
  const today = getTodayStr();

  // 先确保今日行存在（幂等），再原子+1，避免首行边界导致漏加
  run('INSERT OR IGNORE INTO bodhi_daily (userId, date, water, waterCount) VALUES (?, ?, 0, 0)', [userId, today]);
  run('UPDATE bodhi_daily SET water = water + 1 WHERE userId = ? AND date = ?', [userId, today]);

  res.json({ code: 200 });
});

// 获取养成日志
router.get('/logs', auth, (req, res) => {
  const userId = req.user.id;
  const records = query('SELECT * FROM bodhi_records WHERE userId = ? ORDER BY createTime DESC', [userId]);

  const config = getBodhiConfig();
  const totalRequired = getStageEnds(config.stages).pop();

  const result = records.map(r => {
    const isCompleted = r.status === 'success' || (r.status !== 'failed' && Number(r.totalWater) >= totalRequired);
    let stageText = '';
    if (r.status === 'failed') {
      stageText = '养成失败';
    } else if (r.status === 'success' || r.status === 'shipped') {
      stageText = '已完成';
    } else {
      // 与主页面同一套阶段语义
      stageText = `第${calcStage(r.totalWater, config.stages).stage + 1}阶段`;
    }

    const statusTextMap = {
      growing: '养成中',
      failed: '养成失败',
      success: '养成成功',
      shipped: '已完成'
    };

    return {
      id: r.id,
      rewardName: r.rewardName,
      rewardImage: r.rewardImage,
      status: r.status,
      statusText: statusTextMap[r.status] || '已完成',
      stageText,
      totalWater: r.totalWater,
      startDate: r.startDate,
      endDate: r.endDate,
      expressCompany: r.expressCompany,
      expressNo: r.expressNo,
      receiverName: r.receiverName,
      receiverPhone: r.receiverPhone,
      receiverRegion: r.receiverRegion,
      receiverAddress: r.receiverAddress
    };
  });

  res.json({ code: 200, data: result });
});

module.exports = router;
