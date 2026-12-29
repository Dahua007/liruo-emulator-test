const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const moment = require('moment');
const { get, query, run, getConfig } = require('../config/db');
const { auth } = require('../middleware/auth');
const { checkTextContent } = require('../utils/security');
const fortuneLedger = require('../services/fortuneLedger');
const fortuneTask = require('../services/fortuneTask');
const chanlinConfigService = require('../services/chanlinConfig');

// 读取记录里保存的供奉时长（小时）；旧记录没有 extra 时按 1 小时
function recordHours(record) {
  if (!record || !record.extra) return 1;
  try {
    const extra = JSON.parse(record.extra);
    const hours = Number(extra && extra.hours);
    return hours > 0 ? hours : 1;
  } catch (e) {
    return 1;
  }
}

// 蜡烛 / 鲜花是否仍在展示中
function isStillActive(record, hours) {
  return !!record && moment(record.createTime).add(hours, 'hours').isAfter(moment());
}

// 时光册上的蜡烛 / 鲜花展示状态：同一张卡的主用户与被邀请好友共用，任一成员点烛 / 献花后所有成员都看到。
// 取这张卡所有成员的记录里，仍在展示期内且结束时间最晚的那条（hoursOf 为该条记录的展示时长）
function latestActiveRecord(monumentId, type, hoursOf) {
  const rows = query(`
    SELECT * FROM user_records
    WHERE monumentId = ? AND type = ?
    ORDER BY createTime DESC
    LIMIT 50
  `, [monumentId, type]);
  let best = null;
  let bestEnd = 0;
  rows.forEach(row => {
    const end = moment(row.createTime).add(hoursOf(row), 'hours').valueOf();
    if (end > Date.now() && end > bestEnd) { best = row; bestEnd = end; }
  });
  return best;
}

// ---------- 共祭访问权限 ----------
// 主用户拥有全部权限；被邀请的好友按 monument_family 里的开关（canUpload / canEdit）获得权限；
// 既不是主用户也不是好友的，返回 null（列表、详情、敬拜、点烛、献花、相册等全部拒绝）
function getAccess(id, userId) {
  const monument = get('SELECT * FROM monuments WHERE id = ?', [id]);
  if (!monument) return null;
  if (Number(monument.userId) === Number(userId)) {
    return { monument, isOwner: true, member: null, canUpload: true, canEdit: true };
  }
  const member = get('SELECT * FROM monument_family WHERE monumentId = ? AND userId = ?', [id, userId]);
  if (!member) return null;
  return { monument, isOwner: false, member, canUpload: !!member.canUpload, canEdit: !!member.canEdit };
}

// 获取时光册列表
router.get('/list', auth, async (req, res) => {
  // 自己创建的 + 被邀请共祭的（好友进入后卡片一直在，直到主用户删除）
  let monuments = query(`
    SELECT m.* FROM monuments m WHERE m.userId = ?
    UNION
    SELECT m.* FROM monuments m JOIN monument_family f ON f.monumentId = m.id WHERE f.userId = ?
    ORDER BY createTime DESC
  `, [req.user.id, req.user.id]);
  const members = query('SELECT * FROM monument_family WHERE userId = ?', [req.user.id]);
  const memberMap = {};
  members.forEach(m => { memberMap[m.monumentId] = m; });
  
  // 计算蜡烛状态和献花状态（时长取后台配置：点烛按时长，鲜花按展示时间）
  const today = moment().format('YYYY-MM-DD');
  const chanlinConfig = getConfig('chanlinConfig') || {};
  const flowerHours = chanlinConfig.flowerHours || 1;
  
  monuments = monuments.map(m => {
    // 蜡烛 / 鲜花状态：这张卡所有成员（主用户 + 好友）共用，任一成员点烛 / 献花后同步展示
    const candleRecord = latestActiveRecord(m.id, 'lightCandle', recordHours);
    const isCandleLit = !!candleRecord;
    const flowerRecord = latestActiveRecord(m.id, 'offerFlower', () => flowerHours);
    const hasFlower = !!flowerRecord;

    // 累计点烛与献花（列表卡片展示）：只统计当前用户自己的记录
    const candleTotal = get(`
      SELECT COUNT(*) AS cnt FROM user_records
      WHERE userId = ? AND monumentId = ? AND type = 'lightCandle'
    `, [req.user.id, m.id]);
    const flowerTotal = get(`
      SELECT COUNT(*) AS cnt FROM user_records
      WHERE userId = ? AND monumentId = ? AND type = 'offerFlower'
    `, [req.user.id, m.id]);
    
    const member = memberMap[m.id];
    // 共同记录人数：主用户 + 已加入的好友
    const memberCountResult = get('SELECT COUNT(*) AS cnt FROM monument_family WHERE monumentId = ?', [m.id]);
    return {
      ...m,
      isCandleLit,
      hasFlower,
      memberCount: 1 + (memberCountResult ? Number(memberCountResult.cnt) : 0),
      candleHours: candleTotal ? candleTotal.cnt : 0,
      flowerCount: flowerTotal ? flowerTotal.cnt : 0,
      // 列表卡片按钮：主用户可编辑、删除时光册；好友按开关可编辑，删除按钮常驻（退出共祭）
      isOwner: !member,
      canEdit: !member || !!member.canEdit
    };
  });
  
  res.json({ code: 200, data: monuments });
});

// 创建时光册
router.post('/create', auth, async (req, res) => {
  const { name, image, imageThumb, birthDate, deathDate, content } = req.body;
  
  if (!name || !birthDate || !deathDate) {
    return res.json({ code: 400, message: '名称、相伴开始日期、相伴结束日期为必填项' });
  }
  
  if (content && content.length > 800) {
    return res.json({ code: 400, message: '一句话念想不能超过800字' });
  }
  
  // 非会员只能创建1个
  const countResult = get('SELECT COUNT(*) as count FROM monuments WHERE userId = ?', [req.user.id]);
  const userMonumentCount = countResult ? countResult.count : 0;
  
  // 非会员仅可创建1张时光册，会员不限
  if (!req.user.isVip && userMonumentCount >= 1) {
    return res.json({ code: 403, message: '非会员仅可创建1本时光册，开通会员使用全部功能', needVip: true });
  }
  
  // 内容安全检测（时光册名称 + 生平简介，论坛场景）
  {
    const securityCheck = await checkTextContent(`${name || ''} ${content || ''}`, { userId: req.user.id, scene: 3 });
    if (!securityCheck.pass) {
      return res.json({ code: 400, message: securityCheck.message });
    }
  }
  
  const now = new Date().toISOString();
  const result = run(`
    INSERT INTO monuments (userId, name, image, imageThumb, birthDate, deathDate, content, createTime, updateTime)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [req.user.id, name, image || '', imageThumb || '', birthDate, deathDate, content || '', now, now]);
  
  // 获取刚创建的时光册
  const monument = get('SELECT * FROM monuments WHERE id = ?', [result.lastInsertRowid]);
  
  // 更新用户时光册数量
  run('UPDATE users SET monumentCount = ? WHERE id = ?', [userMonumentCount + 1, req.user.id]);

  // 宝石任务「添加时光册」：每日创建成功一次即完成（每日限一次）
  const fortune = fortuneTask.grant(req.user.id, 'monument');
  
  res.json({ code: 200, message: '时光册创建成功', data: Object.assign({}, monument, fortune) });
});

// 更新时光册
router.post('/update/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  const { name, image, imageThumb, birthDate, deathDate, content } = req.body;
  
  // 主用户可编辑；被邀请的好友需主用户开启「允许编辑」
  const access = getAccess(id, req.user.id);
  if (!access) {
    return res.json({ code: 404, message: '时光册不存在' });
  }
  if (!access.canEdit) {
    return res.json({ code: 403, message: '主用户未开放编辑权限' });
  }
  const monument = access.monument;
  
  // 名称与简介变更时做内容安全检测（论坛场景）
  if (name || content !== undefined) {
    const securityCheck = await checkTextContent(`${name || ''} ${content || ''}`, { userId: req.user.id, scene: 3 });
    if (!securityCheck.pass) {
      return res.json({ code: 400, message: securityCheck.message });
    }
  }

  const updates = [];
  const params = [];
  
  if (name) {
    updates.push('name = ?');
    params.push(name);
  }
  if (image !== undefined) {
    updates.push('image = ?');
    params.push(image);
    // 换了照片时同步更新列表缩略图（没有传则清空，列表回退用原图）
    updates.push('imageThumb = ?');
    params.push(imageThumb || '');
  } else if (imageThumb !== undefined) {
    // 只补缩略图（旧时光册进入详情页时自动生成）
    updates.push('imageThumb = ?');
    params.push(imageThumb || '');
  }
  if (birthDate) {
    updates.push('birthDate = ?');
    params.push(birthDate);
  }
  if (deathDate) {
    updates.push('deathDate = ?');
    params.push(deathDate);
  }
  if (content !== undefined) {
    if (content.length > 800) {
      return res.json({ code: 400, message: '档案资料不能超过800字' });
    }
    updates.push('content = ?');
    params.push(content);
  }
  
  if (updates.length === 0) {
    return res.json({ code: 200, message: '更新成功' });
  }
  
  updates.push('updateTime = ?');
  params.push(new Date().toISOString());
  params.push(id);
  
  run(`UPDATE monuments SET ${updates.join(', ')} WHERE id = ?`, params);
  
  res.json({ code: 200, message: '更新成功' });
});

// 删除时光册（仅主用户；被邀请的好友不展示删除按钮，删除后好友的卡片同步消失）
router.post('/delete/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  
  // 仅主用户可删除；被邀请的好友即使有编辑权限也不能删除
  const monument = get('SELECT * FROM monuments WHERE id = ? AND userId = ?', [id, req.user.id]);
  if (!monument) {
    return res.json({ code: 404, message: '时光册不存在' });
  }
  
  // 删除相关照片和记录
  run('DELETE FROM monuments WHERE id = ?', [id]);
  run('DELETE FROM monument_photos WHERE monumentId = ?', [id]);
  run('DELETE FROM user_records WHERE monumentId = ?', [id]);
  run('DELETE FROM monument_family WHERE monumentId = ?', [id]);
  run('DELETE FROM monument_invites WHERE monumentId = ?', [id]);
  
  // 更新用户时光册数量
  const countResult = get('SELECT COUNT(*) as count FROM monuments WHERE userId = ?', [req.user.id]);
  const newCount = countResult ? countResult.count : 0;
  run('UPDATE users SET monumentCount = ? WHERE id = ?', [newCount, req.user.id]);
  
  res.json({ code: 200, message: '删除成功' });
});

// 获取时光册详情
router.get('/detail/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  const today = moment().format('YYYY-MM-DD');
  const chanlinConfig = getConfig('chanlinConfig') || {};
  const flowerHours = chanlinConfig.flowerHours || 1;
  
  // 主用户或被邀请的好友可查看；其他人（例如通过普通分享进入）提示需好友邀请
  const access = getAccess(id, req.user.id);
  if (!access) {
    return res.json({ code: 403, message: '这张时光册尚未对你开放，请等待好友邀请', notMember: true });
  }
  const monument = access.monument;
  
  // 蜡烛状态：这张卡所有成员共用，任一成员点烛后所有成员都看到点亮（取仍在燃烧、且熄灭时间最晚的一条）
  const candleRecord = latestActiveRecord(id, 'lightCandle', recordHours);
  // 「今日已点烛」仍按当前用户自己的记录判断（用于控制本人今天能否再点）
  const myCandleToday = get(`
    SELECT * FROM user_records
    WHERE userId = ? AND monumentId = ? AND type = 'lightCandle' AND date = ?
    ORDER BY createTime DESC
    LIMIT 1
  `, [req.user.id, id, today]);
  
  let isCandleLit = false;
  let candleTime = null;
  let hasLitCandleToday = false;
  let candleHours = 1;
  
  if (candleRecord) {
    candleHours = recordHours(candleRecord);
    isCandleLit = true;
    candleTime = candleRecord.createTime;
  }
  hasLitCandleToday = !!myCandleToday;
  
  // 献花状态：这张卡所有成员共用，任一成员献花后所有成员都看到（展示时长取后台配置）
  const flowerRecord = latestActiveRecord(id, 'offerFlower', () => flowerHours);
  
  let hasFlower = false;
  let flowerTime = null;
  let flowerImage = '';
  let flowerKey = 'normal';
  
  if (flowerRecord) {
    hasFlower = true;
    flowerTime = flowerRecord.createTime;
    try { flowerKey = JSON.parse(flowerRecord.extra || '{}').flower || 'normal'; } catch (e) {}
    const flowerOpt = (chanlinConfig.flowers || []).find(f => f.key === flowerKey);
    flowerImage = (flowerOpt && flowerOpt.image) || '';
  }
  
  // 照片数量
  const photoCountResult = get('SELECT COUNT(*) as count FROM monument_photos WHERE monumentId = ?', [id]);
  const photoCount = photoCountResult ? photoCountResult.count : 0;
  
  // 统计今日与累计：只统计当前用户自己的记录（各成员各自统计，不汇总）；点烛按时长累加小时数，献花按束数
  // 今日状态：所有成员（主用户 + 被邀请的好友）今天的点烛 / 献花记录，名称取备注名或用户名前两个字，每日 0 点自然清空（按 date 过滤）
  const familyMembers = query(`
    SELECT f.id AS familyId, f.userId, f.canUpload, f.canEdit, f.remark, f.createTime, u.nickname, u.avatar
    FROM monument_family f LEFT JOIN users u ON u.id = f.userId
    WHERE f.monumentId = ? ORDER BY f.createTime ASC
  `, [id]);
  const nameOf = {};
  familyMembers.forEach(m => { nameOf[String(m.userId)] = m.remark || m.nickname || '好友'; });
  const ownerUser = get('SELECT nickname FROM users WHERE id = ?', [monument.userId]);
  nameOf[String(monument.userId)] = (ownerUser && ownerUser.nickname) || '我';
  // 今日状态里的称呼：当前查看者自己的记录显示「我」（被邀请的好友查看时，主用户显示其昵称）
  nameOf[String(req.user.id)] = '我';
  const memberIds = [monument.userId, ...familyMembers.map(m => m.userId)];
  const todayLogs = query(`
    SELECT id, userId, type, createTime FROM user_records
    WHERE monumentId = ? AND type IN ('lightCandle', 'offerFlower') AND date = ?
    ORDER BY createTime DESC
  `, [id, today]);
  const diffMinutes = (t) => Math.max(0, Math.floor((Date.now() - moment(t).valueOf()) / 60000));
  const familyLogs = todayLogs.filter(r => memberIds.map(Number).includes(Number(r.userId))).map(r => {
    const full = String(nameOf[String(r.userId)] || '好友');
    const mins = diffMinutes(r.createTime);
    return {
      id: r.id,
      userId: r.userId,
      who: full.slice(0, 2),
      text: r.type === 'lightCandle' ? '今天点亮了一盏暖灯。' : '今天送出了一束小花。',
      time: mins < 1 ? '刚刚' : (mins < 60 ? `${mins} 分钟前` : moment(r.createTime).format('HH:mm'))
    };
  });
  // 今日到访：今天在这张卡上有任意记录的不同成员数
  const visitedRows = query(`SELECT DISTINCT userId FROM user_records WHERE monumentId = ? AND date = ?`, [id, today]);
  const familyVisitedToday = visitedRows.filter(v => memberIds.map(Number).includes(Number(v.userId))).length;

  const sumHours = (withToday) => {
    const rows = withToday
      ? query(`SELECT extra FROM user_records WHERE userId = ? AND monumentId = ? AND type = 'lightCandle' AND date = ?`, [req.user.id, id, today])
      : query(`SELECT extra FROM user_records WHERE userId = ? AND monumentId = ? AND type = 'lightCandle'`, [req.user.id, id]);
    return rows.reduce((sum, r) => sum + recordHours(r), 0);
  };
  const countRecords = (type, withToday) => {
    const row = withToday
      ? get(`SELECT COUNT(*) AS cnt FROM user_records WHERE userId = ? AND monumentId = ? AND type = ? AND date = ?`, [req.user.id, id, type, today])
      : get(`SELECT COUNT(*) AS cnt FROM user_records WHERE userId = ? AND monumentId = ? AND type = ?`, [req.user.id, id, type]);
    return row ? row.cnt : 0;
  };
  
  res.json({
    code: 200,
    data: {
      ...monument,
      isCandleLit,
      candleTime,
      candleHours,
      hasLitCandleToday,
      hasFlower,
      flowerTime,
      flowerHours,
      flowerImage,
      flowerKey,
      photoCount,
      // 时光册详情页通用图（后台「丰碑详情页配置」）：背景图与蜡烛图
      cardBg: chanlinConfig.monumentBg || '',
      candleImage: chanlinConfig.monumentCandleImage || '',
      // 今日 + 累计：点烛按小时、献花按束数
      candleToday: sumHours(true),
      candleTotal: sumHours(false),
      flowerToday: countRecords('offerFlower', true),
      flowerTotal: countRecords('offerFlower', false),
      // 致意：今日 / 累计（按当前用户自己的记录统计）
      worshipToday: countRecords('worship', true),
      worshipTotal: countRecords('worship', false),
      // 点烛 / 献花弹窗：标签、兑换文案与宝石取后台配置
      candleSheet: {
        title: (chanlinConfig.candle && chanlinConfig.candle.title) || '敬点长明烛 · 选择时长',
        subtitle: (chanlinConfig.candle && chanlinConfig.candle.subtitle) || '',
        options: chanlinConfigService.optionsForUser((chanlinConfig.candle && chanlinConfig.candle.options) || chanlinConfigService.DEFAULT_OIL_OPTIONS, req.user.isVip)
      },
      flowerSheet: {
        title: chanlinConfig.flowerTitle || '敬献心花 · 选择花束',
        subtitle: chanlinConfig.flowerSubtitle || '',
        options: (chanlinConfig.flowers || []).slice(0, 4).map(f => ({
          key: f.key,
          label: f.label,
          image: f.image,
          desc: Number(f.cost) > 0 ? (f.desc || `${f.cost} 宝石`) : (f.desc || '免费'),
          cost: Number(f.cost) || 0,
          free: Number(f.cost) === 0,
          vipOnly: !!f.vipOnly,
          locked: !req.user.isVip && !!f.vipOnly
        }))
      },
      fortuneBalance: fortuneLedger.balance(req.user.id),
      isVip: req.user.isVip,
      // 共祭：isOwner 为主用户（展示「共祭」/邀请 / 管理入口）；好友按开关获得上传相册 / 编辑权限；好友列表与今日状态对所有成员可见
      isOwner: access.isOwner,
      canUpload: access.canUpload,
      canEdit: access.canEdit,
      familyMembers: familyMembers.map(m => ({ ...m, canUpload: !!m.canUpload, canEdit: !!m.canEdit })),
      // 主用户昵称与当前用户 id：被邀请的好友查看时，共祭头像展示「主用户 + 我」
      ownerName: (ownerUser && ownerUser.nickname) || '',
      selfUserId: req.user.id,
      familyVisitedToday,
      familyLogs
    }
  });
});

// 敬拜
router.post('/worship/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  const today = moment().format('YYYY-MM-DD');
  
  // 主用户与被邀请的好友都可敬拜 / 点烛 / 献花 / 编辑生平（编辑需开关）
  const access = getAccess(id, req.user.id);
  if (!access) {
    return res.json({ code: 403, message: '这张时光册尚未对你开放，请等待好友邀请', notMember: true });
  }
  const monument = access.monument;

  // 敬拜次数不限（不管是不是会员）

  // 记录敬拜
  run(`
    INSERT INTO user_records (userId, monumentId, type, count, date, createTime)
    VALUES (?, ?, 'worship', 1, ?, ?)
  `, [req.user.id, id, today, new Date().toISOString()]);
  
  res.json({ code: 200, message: '敬拜成功' });
});

// 点烛：半屏弹窗选择时长（一小时 / 一日 / 七日 / 四十九日，取后台配置）
// 非会员只可选非会员开放的时长且每日 1 次；会员按时长用宝石兑换；蜡烛燃烧中不可再次点烛
router.post('/light-candle/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  const today = moment().format('YYYY-MM-DD');
  const now = new Date();
  
  // 主用户与被邀请的好友都可敬拜 / 点烛 / 献花 / 编辑生平（编辑需开关）
  const access = getAccess(id, req.user.id);
  if (!access) {
    return res.json({ code: 403, message: '这张时光册尚未对你开放，请等待好友邀请', notMember: true });
  }
  const monument = access.monument;

  const chanlinConfig = getConfig('chanlinConfig') || {};
  const options = (chanlinConfig.candle && chanlinConfig.candle.options) || chanlinConfigService.DEFAULT_OIL_OPTIONS;
  const duration = String((req.body || {}).duration || '1h');
  const opt = options.find(o => o.key === duration);
  if (!opt) {
    return res.json({ code: 400, message: '请选择时长' });
  }
  const hours = chanlinConfigService.DURATION_HOURS[opt.key] || 1;

  // 非会员：一日 / 七日 / 四十九日不可选
  if (!req.user.isVip && opt.vipOnly) {
    return res.json({ code: 403, message: '开通会员解锁更多时长', needVip: true, limitType: 'candle' });
  }

  // 蜡烛仍在燃烧中（按上次点烛时长计算）
  const latestCandle = get(`
    SELECT * FROM user_records 
    WHERE userId = ? AND monumentId = ? AND type = 'lightCandle'
    ORDER BY createTime DESC
    LIMIT 1
  `, [req.user.id, id]);
  
  if (isStillActive(latestCandle, recordHours(latestCandle))) {
    return res.json({ code: 400, message: '蜡烛还在点亮中，请稍后' });
  }

  // 非会员每日点烛限1次（跨所有时光册全局计数），会员不限
  if (!req.user.isVip) {
    const cRow = get(`SELECT COUNT(*) AS cnt FROM user_records WHERE userId = ? AND type = 'lightCandle' AND date = ?`, [req.user.id, today]);
    if (cRow && cRow.cnt >= 1) {
      return res.json({ code: 403, message: '非会员每日明烛限1次，开通会员使用全部功能', needVip: true, limitType: 'candle' });
    }
  }

  // 兑换宝石（一小时免费，其余按后台配置）
  const cost = Math.max(0, Number(opt.cost) || 0);
  if (cost > 0 && fortuneLedger.balance(req.user.id) < cost) {
    return res.json({ code: 400, message: `宝石不足，需要 ${cost} 宝石`, needFortune: true });
  }
  
  // 记录点烛（extra 保存本次供奉时长，用于计算燃烧状态与统计）
  const result = run(`
    INSERT INTO user_records (userId, monumentId, type, count, date, createTime, extra)
    VALUES (?, ?, 'lightCandle', ?, ?, ?, ?)
  `, [req.user.id, id, hours, today, now.toISOString(), JSON.stringify({ duration: opt.key, hours })]);
  if (cost > 0) {
    fortuneLedger.record(req.user.id, 'expense', `明烛 · ${opt.label}`, cost, 'monument', result.lastInsertRowid);
  }
  
  res.json({
    code: 200,
    message: latestCandle ? '明烛成功' : '明烛成功',
    data: {
      isCandleLit: true,
      candleTime: now.toISOString(),
      candleHours: hours,
      duration: opt.key,
      cost,
      balance: fortuneLedger.balance(req.user.id)
    }
  });
});

// 献花：半屏弹窗选择花束（普通花 / 百合 / 康乃馨 / 菊花，取后台配置）
// 非会员只可选非会员开放的花且每日 1 次；会员普通花免费、其余用宝石兑换；鲜花展示期间不可再次献花
router.post('/offer-flower/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  const today = moment().format('YYYY-MM-DD');
  
  // 主用户与被邀请的好友都可敬拜 / 点烛 / 献花 / 编辑生平（编辑需开关）
  const access = getAccess(id, req.user.id);
  if (!access) {
    return res.json({ code: 403, message: '这张时光册尚未对你开放，请等待好友邀请', notMember: true });
  }
  const monument = access.monument;

  const chanlinConfig = getConfig('chanlinConfig') || {};
  const flowers = (chanlinConfig.flowers || []).slice(0, 4);
  const flowerKey = String((req.body || {}).flower || 'normal');
  const opt = flowers.find(f => f.key === flowerKey);
  if (!opt) {
    return res.json({ code: 400, message: '请选择花束' });
  }
  const flowerHours = Math.max(1, Number(chanlinConfig.flowerHours) || 1);

  // 非会员：百合 / 康乃馨 / 菊花不可选
  if (!req.user.isVip && opt.vipOnly) {
    return res.json({ code: 403, message: '开通会员解锁百合、康乃馨、菊花', needVip: true, limitType: 'flower' });
  }

  // 鲜花仍在展示中（取后台配置的展示时间）
  const latestFlower = get(`
    SELECT * FROM user_records 
    WHERE userId = ? AND monumentId = ? AND type = 'offerFlower'
    ORDER BY createTime DESC
    LIMIT 1
  `, [req.user.id, id]);
  
  if (isStillActive(latestFlower, flowerHours)) {
    return res.json({ code: 400, message: '鲜花还在展示中，请稍后' });
  }

  // 非会员每日献花限1次（跨所有时光册全局计数），会员不限
  if (!req.user.isVip) {
    const fRow = get(`SELECT COUNT(*) AS cnt FROM user_records WHERE userId = ? AND type = 'offerFlower' AND date = ?`, [req.user.id, today]);
    if (fRow && fRow.cnt >= 1) {
      return res.json({ code: 403, message: '非会员每日献花限1次，开通会员使用全部功能', needVip: true, limitType: 'flower' });
    }
  }

  // 兑换宝石（普通花免费，其余按后台配置）
  const cost = Math.max(0, Number(opt.cost) || 0);
  if (cost > 0 && fortuneLedger.balance(req.user.id) < cost) {
    return res.json({ code: 400, message: `宝石不足，需要 ${cost} 宝石`, needFortune: true });
  }
  
  // 记录献花（extra 保存花束类型，用于展示对应花图）
  const now = new Date().toISOString();
  const result = run(`
    INSERT INTO user_records (userId, monumentId, type, count, date, createTime, extra)
    VALUES (?, ?, 'offerFlower', 1, ?, ?, ?)
  `, [req.user.id, id, today, now, JSON.stringify({ flower: opt.key, hours: flowerHours })]);
  if (cost > 0) {
    fortuneLedger.record(req.user.id, 'expense', `献花 · ${opt.label}`, cost, 'monument', result.lastInsertRowid);
  }
  
  res.json({
    code: 200,
    message: '献花成功',
    data: {
      hasFlower: true,
      flowerTime: now,
      flowerHours,
      flowerKey: opt.key,
      flowerImage: opt.image || '',
      cost,
      balance: fortuneLedger.balance(req.user.id)
    }
  });
});

// 获取忆亲照片列表
router.get('/photos/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  
  // 主用户与被邀请的好友均可查看相册（非会员也可进入浏览）
  const access = getAccess(id, req.user.id);
  if (!access) {
    return res.json({ code: 403, message: '这张时光册尚未对你开放，请等待好友邀请', notMember: true });
  }
  
  const photos = query(`
    SELECT * FROM monument_photos 
    WHERE monumentId = ? 
    ORDER BY createTime DESC
  `, [id]);
  
  // 上传入口：好友需主用户开启「允许上传照片至相册」；非会员也展示入口，点击上传时引导开通会员（见 /photos/upload）
  res.json({ code: 200, data: photos, canUpload: !!access.canUpload, isVip: !!req.user.isVip });
});

// 上传忆亲照片
router.post('/photos/upload/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  const { photos } = req.body;
  
  if (!photos || !Array.isArray(photos) || photos.length === 0) {
    return res.json({ code: 400, message: '请选择要上传的照片' });
  }
  
  // 上传权限：主用户默认可上传；好友需主用户开启「允许上传照片至相册」；数量按会员身份限制（非会员 1 张 / 会员 50 张）
  const access = getAccess(id, req.user.id);
  if (!access) {
    return res.json({ code: 403, message: '这张时光册尚未对你开放，请等待好友邀请', notMember: true });
  }
  
  if (!access.canUpload) {
    return res.json({ code: 403, message: '主用户未开放上传照片权限', needUpload: true });
  }
  
  // 上传数量：非会员每本时光册最多 1 张，会员最多 50 张
  const maxCount = req.user.isVip ? 50 : 1;
  const countResult = get('SELECT COUNT(*) as count FROM monument_photos WHERE monumentId = ?', [id]);
  const currentPhotoCount = countResult ? countResult.count : 0;
  
  if (currentPhotoCount >= maxCount) {
    if (!req.user.isVip) {
      return res.json({ code: 403, message: '非会员每本时光册只能上传1张照片，开通会员可上传更多', needVip: true });
    }
    return res.json({ code: 400, message: '每本时光册最多上传50张照片' });
  }
  
  // 一次只传一张：超出剩余数量时只提示，不截断
  if (currentPhotoCount + photos.length > maxCount) {
    return res.json({ code: 400, message: `每本时光册最多上传${maxCount}张照片` });
  }
  
  const now = new Date().toISOString();
  const newPhotos = [];
  
  for (const url of photos) {
    const type = url.endsWith('.mp4') ? 'video' : 'image';
    const ins = run(`
      INSERT INTO monument_photos (monumentId, userId, url, type, createTime)
      VALUES (?, ?, ?, ?, ?)
    `, [id, req.user.id, url, type, now]);
    
    const photo = get('SELECT * FROM monument_photos WHERE id = ?', [ins.lastInsertRowid]);
    if (photo) newPhotos.push(photo);
  }
  
  res.json({ code: 200, message: '上传成功', data: newPhotos });
});

// 删除照片
router.post('/photos/delete/:photoId', auth, async (req, res) => {
  const photoId = parseInt(req.params.photoId);
  
  const photo = get('SELECT * FROM monument_photos WHERE id = ? AND userId = ?', [photoId, req.user.id]);
  if (!photo) {
    return res.json({ code: 404, message: '照片不存在' });
  }
  
  run('DELETE FROM monument_photos WHERE id = ?', [photoId]);
  
  res.json({ code: 200, message: '删除成功' });
});

// 更新档案资料
router.post('/content/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  const { content } = req.body;
  
  if (content && content.length > 800) {
    return res.json({ code: 400, message: '档案资料不能超过800字' });
  }
  
  // 主用户与被邀请的好友都可敬拜 / 点烛 / 献花 / 编辑生平（编辑需开关）
  const access = getAccess(id, req.user.id);
  if (!access) {
    return res.json({ code: 403, message: '这张时光册尚未对你开放，请等待好友邀请', notMember: true });
  }
  if (!access.canEdit) {
    return res.json({ code: 403, message: '主用户未开放编辑权限' });
  }
  const monument = access.monument;
  
  if (content) {
    const securityCheck = await checkTextContent(content, { userId: req.user.id, scene: 3 });
    if (!securityCheck.pass) {
      return res.json({ code: 400, message: securityCheck.message });
    }
  }
  
  run('UPDATE monuments SET content = ?, updateTime = ? WHERE id = ?', [content || '', new Date().toISOString(), id]);
  
  res.json({ code: 200, message: '保存成功' });
});

// ---------- 共祭：邀请好友 ----------
// 每张时光册最多可邀请成功的好友数
const FAMILY_MAX = 10;
// 当前已加入的好友数
function familyCount(monumentId) {
  const row = get('SELECT COUNT(*) as count FROM monument_family WHERE monumentId = ?', [monumentId]);
  return row ? row.count : 0;
}

// 主用户生成邀请令牌：每次「微信转发邀请好友」都按当前开关生成一条，分享卡片 path 携带 token
router.post('/family/invite/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  const monument = get('SELECT * FROM monuments WHERE id = ? AND userId = ?', [id, req.user.id]);
  if (!monument) {
    return res.json({ code: 404, message: '时光册不存在' });
  }
  // 好友已满时不再生成邀请令牌
  if (familyCount(id) >= FAMILY_MAX) {
    return res.json({ code: 400, message: '好友最多可邀请 ' + FAMILY_MAX + ' 位，当前已满' });
  }
  const canUpload = !!(req.body || {}).canUpload;
  const canEdit = !!(req.body || {}).canEdit;
  const token = crypto.randomBytes(16).toString('hex');
  run(`
    INSERT INTO monument_invites (token, monumentId, userId, canUpload, canEdit, createTime)
    VALUES (?, ?, ?, ?, ?, ?)
  `, [token, id, req.user.id, canUpload ? 1 : 0, canEdit ? 1 : 0, new Date().toISOString()]);
  res.json({
    code: 200,
    data: {
      token,
      // 分享卡片落地路径：被邀请人打开后进入这张时光册的详情页并自动加入
      path: `/pages/monument/detail?id=${id}&invite=${token}`
    }
  });
});

// 被邀请人打开分享卡片：按令牌加入对应时光册（令牌绑定 monumentId，绝不会加入别的卡片）
router.post('/family/join', auth, async (req, res) => {
  const token = String((req.body || {}).token || '').trim();
  if (!token) {
    return res.json({ code: 400, message: '邀请链接无效' });
  }
  const invite = get('SELECT * FROM monument_invites WHERE token = ?', [token]);
  const monument = invite && get('SELECT * FROM monuments WHERE id = ?', [invite.monumentId]);
  if (!invite || !monument) {
    return res.json({ code: 404, message: '邀请已失效，请让好友重新发起邀请' });
  }
  const monumentId = monument.id;
  // 主用户自己点开自己的邀请：不需要加入
  if (Number(monument.userId) === Number(req.user.id)) {
    return res.json({ code: 200, data: { monumentId, isOwner: true } });
  }
  // 已是好友：保留现有权限（不因再次点开旧链接而被降权）；新加入：按令牌里的开关
  const existing = get('SELECT * FROM monument_family WHERE monumentId = ? AND userId = ?', [monumentId, req.user.id]);
  if (!existing) {
    // 好友已满：新用户不能再加入（已是好友的不受影响）
    if (familyCount(monumentId) >= FAMILY_MAX) {
      return res.json({ code: 400, message: '这张时光册的好友已满（最多 ' + FAMILY_MAX + ' 位），暂时无法加入' });
    }
    run(`
      INSERT INTO monument_family (monumentId, userId, canUpload, canEdit, createTime)
      VALUES (?, ?, ?, ?, ?)
    `, [monumentId, req.user.id, invite.canUpload ? 1 : 0, invite.canEdit ? 1 : 0, new Date().toISOString()]);
  }
  res.json({ code: 200, data: { monumentId, joined: !existing } });
});

// 主用户查看好友列表及权限（详情页「好友共祭」区域）
router.get('/family/list/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  const monument = get('SELECT * FROM monuments WHERE id = ? AND userId = ?', [id, req.user.id]);
  if (!monument) {
    return res.json({ code: 404, message: '时光册不存在' });
  }
  const members = query(`
    SELECT f.id, f.userId, f.canUpload, f.canEdit, f.remark, f.createTime, u.nickname, u.avatar
    FROM monument_family f LEFT JOIN users u ON u.id = f.userId
    WHERE f.monumentId = ? ORDER BY f.createTime ASC
  `, [id]).map(m => ({ ...m, canUpload: !!m.canUpload, canEdit: !!m.canEdit, name: m.remark || m.nickname || '好友' }));
  res.json({ code: 200, data: members });
});

// 主用户编辑好友备注名（仅主用户可操作；备注名用于「好友共祭」今日状态里的称呼）
router.post('/family/remark', auth, async (req, res) => {
  const { monumentId, userId } = req.body || {};
  const remark = String((req.body || {}).remark || '').trim().slice(0, 10);
  const id = parseInt(monumentId);
  const monument = get('SELECT * FROM monuments WHERE id = ? AND userId = ?', [id, req.user.id]);
  if (!monument) {
    return res.json({ code: 404, message: '时光册不存在' });
  }
  const member = get('SELECT * FROM monument_family WHERE monumentId = ? AND userId = ?', [id, userId]);
  if (!member) {
    return res.json({ code: 404, message: '好友不存在' });
  }
  run('UPDATE monument_family SET remark = ? WHERE id = ?', [remark, member.id]);
  res.json({ code: 200, message: '备注已保存' });
});

// 主用户移除好友：删除 monument_family 记录，被邀请用户的丰碑列表里这张卡同步消失；主用户自己不可被移除
router.post('/family/remove', auth, async (req, res) => {
  const { monumentId, userId } = req.body || {};
  const id = parseInt(monumentId);
  const monument = get('SELECT * FROM monuments WHERE id = ? AND userId = ?', [id, req.user.id]);
  if (!monument) {
    return res.json({ code: 404, message: '时光册不存在' });
  }
  if (Number(userId) === Number(req.user.id)) {
    return res.json({ code: 400, message: '不能移除自己' });
  }
  run('DELETE FROM monument_family WHERE monumentId = ? AND userId = ?', [id, userId]);
  res.json({ code: 200, message: '已移除' });
});

// 被邀请的好友自行退出共祭：删除自己的好友记录，之后列表不再显示这张卡；
// 主用户的好友共祭头像与「管理权限」列表读的都是 monument_family，会自动同步移除
router.post('/family/leave', auth, async (req, res) => {
  const id = parseInt((req.body || {}).monumentId);
  if (!id) {
    return res.json({ code: 400, message: '参数错误' });
  }
  const monument = get('SELECT * FROM monuments WHERE id = ?', [id]);
  if (!monument) {
    return res.json({ code: 404, message: '时光册不存在' });
  }
  // 主用户不能通过此接口退出（删除时光册请走 /delete）
  if (Number(monument.userId) === Number(req.user.id)) {
    return res.json({ code: 400, message: '主用户请直接删除时光册' });
  }
  const removed = run('DELETE FROM monument_family WHERE monumentId = ? AND userId = ?', [id, req.user.id]);
  if (!removed || !removed.changes) {
    return res.json({ code: 404, message: '你已不在这张时光册的好友中' });
  }
  res.json({ code: 200, message: '已退出共祭' });
});

module.exports = router;
