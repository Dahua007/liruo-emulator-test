const express = require('express');
const router = express.Router();
const moment = require('moment');
const { get, query, run, getConfig } = require('../config/db');
const { auth } = require('../middleware/auth');
const fortuneTask = require('../services/fortuneTask');
const fortuneLedger = require('../services/fortuneLedger');
const chanlinConfigService = require('../services/chanlinConfig');
const buddhaEgg = require('../services/buddhaEgg');
const { checkTextContent, generateLotteryNumber } = require('../utils/security');

// 非会员每日礼佛次数上限（不区分佛像，全局计数）
const WORSHIP_DAILY_LIMIT = 3;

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

// 获取神佛列表
router.get('/buddhas', auth, async (req, res) => {
  let buddhas = query('SELECT * FROM buddhas WHERE status = 1 ORDER BY sort ASC');
  
  // 如果用户有自定义排序，使用自定义排序
  if (req.user.buddhaSort && req.user.buddhaSort.length > 0) {
    try {
      const sortArray = JSON.parse(req.user.buddhaSort);
      buddhas.sort((a, b) => {
        const indexA = sortArray.indexOf(a.id);
        const indexB = sortArray.indexOf(b.id);
        return (indexA === -1 ? 999 : indexA) - (indexB === -1 ? 999 : indexB);
      });
    } catch (e) {
      // 解析失败，用默认排序
    }
  }
  
  // 非会员只显示前2个免费的
  if (!req.user.isVip) {
    buddhas = buddhas.map((b, index) => ({
      ...b,
      isFree: !!b.isFree,
      eggEnabled: !!b.eggEnabled,
      locked: index >= 2
    }));
  } else {
    buddhas = buddhas.map(b => ({ 
      ...b, 
      isFree: !!b.isFree,
      eggEnabled: !!b.eggEnabled,
      locked: false 
    }));
  }
  
  const chanlinConfig = getConfig('chanlinConfig') || {};
  // 固定标签（平安/健康/财运/学业/事业/姻缘）→ 对应佛像，体现为禅林页「你想求什么」
  const tags = (chanlinConfig.tags || [])
    .filter(t => t && t.buddhaId)
    .map(t => ({ id: t.id, buddhaId: t.buddhaId }));
  
  res.json({
    code: 200,
    data: {
      chanlinBanner: chanlinConfig.banner,
      buddhas,
      tags
    }
  });
});

// 获取神佛详情
router.get('/buddhas/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  const buddha = get('SELECT * FROM buddhas WHERE id = ? AND status = 1', [id]);
  
  if (!buddha) {
    return res.json({ code: 404, message: '神佛不存在' });
  }
  
  // 转换布尔值
  buddha.isFree = !!buddha.isFree;
  buddha.eggEnabled = !!buddha.eggEnabled;
  
  // 所有佛像入口放开：非会员也可以进入详情页
  
  // 获取用户添油状态（取最新记录判断，不按天过滤）
  const latestOil = get(`
    SELECT * FROM user_records 
    WHERE userId = ? AND buddhaId = ? AND type = 'addOil'
    ORDER BY createTime DESC
    LIMIT 1
  `, [req.user.id, id]);
  
  let oilTime = null;
  let isOilLit = false;
  let hasAddedOilToday = false;
  let oilHours = 1;
  const today = moment().format('YYYY-MM-DD');
  
  if (latestOil) {
    oilTime = latestOil.createTime;
    oilHours = recordHours(latestOil);
    isOilLit = moment(latestOil.createTime).add(oilHours, 'hours').isAfter(moment());
    hasAddedOilToday = latestOil.date === today;
  }

  // 香炉三柱香状态：取最近一次礼拜记录，1小时内视为香在燃
  const latestWorship = get(`
    SELECT * FROM user_records
    WHERE userId = ? AND buddhaId = ? AND type = 'worship'
    ORDER BY createTime DESC
    LIMIT 1
  `, [req.user.id, id]);
  let incenseTime = null;
  let hasIncense = false;
  if (latestWorship) {
    incenseTime = latestWorship.createTime;
    hasIncense = moment().diff(moment(latestWorship.createTime), 'minutes') < 60;
  }

  const chanlinConfig = getConfig('chanlinConfig') || {};

  // 三个按钮下方的统计：跨所有佛像汇总（不是当前这一尊）
  // 礼拜：按次数；添油：按记录里保存的供奉时长（小时）求和
  const worshipTotalRow = get(`SELECT COUNT(*) AS cnt FROM user_records WHERE userId = ? AND type = 'worship' AND buddhaId IS NOT NULL`, [req.user.id]);
  const worshipTodayRow = get(`SELECT COUNT(*) AS cnt FROM user_records WHERE userId = ? AND type = 'worship' AND buddhaId IS NOT NULL AND date = ?`, [req.user.id, today]);
  const oilTotalRow = get(`SELECT COALESCE(SUM(count), 0) AS hours FROM user_records WHERE userId = ? AND type = 'addOil'`, [req.user.id]);
  const oilTodayRow = get(`SELECT COALESCE(SUM(count), 0) AS hours FROM user_records WHERE userId = ? AND type = 'addOil' AND date = ?`, [req.user.id, today]);

  res.json({
    code: 200,
    data: {
      ...buddha,
      lampImage: buddha.lampImage || chanlinConfig.defaultLampImage,
      // 香炉图全佛像通用：取「首页配置」里的香炉图片
      incenseImage: buddha.incenseImage || (getConfig('homeConfig') || {}).incenseImage || '',
      buddhaBg: chanlinConfig.buddhaBg || '',
      isOilLit,
      oilTime,
      oilEndTime: isOilLit ? moment(latestOil.createTime).add(oilHours, 'hours').toISOString() : null,
      oilHours,
      hasAddedOilToday,
      hasIncense,
      incenseTime,
      // 所有佛像汇总：累计礼拜 / 今日礼拜 / 累计添油小时 / 今日添油小时
      worshipTotal: worshipTotalRow ? worshipTotalRow.cnt : 0,
      worshipTodayAll: worshipTodayRow ? worshipTodayRow.cnt : 0,
      oilTotalHours: oilTotalRow ? oilTotalRow.hours : 0,
      oilTodayHours: oilTodayRow ? oilTodayRow.hours : 0,
      // 添油弹窗：时长标签、兑换文案与宝石取后台配置
      oilSheet: {
        title: (chanlinConfig.oil && chanlinConfig.oil.title) || '敬添灯油 · 选择时长',
        subtitle: (chanlinConfig.oil && chanlinConfig.oil.subtitle) || '',
        options: chanlinConfigService.optionsForUser((chanlinConfig.oil && chanlinConfig.oil.options) || chanlinConfigService.DEFAULT_OIL_OPTIONS, req.user.isVip)
      },
      // 顶部「此刻 N 人与你同修」：与小程序端按秒同步推进
      online: chanlinConfigService.onlineSnapshot(),
      fortuneBalance: fortuneLedger.balance(req.user.id),
      isVip: !!req.user.isVip
    }
  });
});

// 礼拜
router.post('/worship/:buddhaId', auth, async (req, res) => {
  const buddhaId = parseInt(req.params.buddhaId);
  
  const buddha = get('SELECT * FROM buddhas WHERE id = ?', [buddhaId]);
  if (!buddha) {
    return res.status(404).json({ code: 404, message: '神佛不存在' });
  }
  
  buddha.isFree = !!buddha.isFree;
  
  // 所有佛像入口已放开：非会员也可礼拜，统一受「非会员每日礼拜限 3 次（不区分佛像）」限制
  
  // 更新礼佛天数
  const today = moment().format('YYYY-MM-DD');
  const user = get('SELECT * FROM users WHERE id = ?', [req.user.id]);

  // 非会员每日礼拜限 3 次（不区分佛像，全局计数），会员不限
  if (!req.user.isVip) {
    const wRow = get(`SELECT COUNT(*) AS cnt FROM user_records WHERE userId = ? AND type = 'worship' AND buddhaId IS NOT NULL AND date = ?`, [req.user.id, today]);
    if (wRow && wRow.cnt >= WORSHIP_DAILY_LIMIT) {
      return res.json({ code: 403, message: `非会员每日礼拜限${WORSHIP_DAILY_LIMIT}次，开通会员使用全部功能`, needVip: true, limitType: 'worship' });
    }
  }

  if (user.lastWorshipDate !== today) {
    const newTotal = (user.totalWorshipDays || 0) + 1;
    run('UPDATE users SET totalWorshipDays = ?, lastWorshipDate = ? WHERE id = ?', [newTotal, today, user.id]);
  }
  
  // 记录行为
  run(`
    INSERT INTO user_records (userId, buddhaId, type, count, date, createTime)
    VALUES (?, ?, 'worship', 1, ?, ?)
  `, [req.user.id, buddhaId, today, new Date().toISOString()]);

  // 宝石任务「禅林礼佛」：礼拜成功后发放一次宝石（每日一次）
  const fortune = fortuneTask.grant(req.user.id, 'worship');
  
  // 检查是否触发彩蛋
  const egg = await checkEggTrigger(req.user, buddha, 'worship', today);
  const incenseTime = new Date().toISOString();

  res.json({
    code: 200,
    message: '礼拜成功',
    data: { egg, incenseTime, fortuneReward: fortune.fortuneReward, fortuneEarned: fortune.fortuneEarned, fortuneBalance: fortune.fortuneBalance }
  });
});

// 添油：半屏弹窗选择时长（一小时 / 一日 / 七日 / 四十九日，取后台配置）
// 所有佛像入口已放开：非会员在任意佛像前均可添油，仅限免费时长且每日 1 次；会员按时长用宝石兑换；油灯燃烧中不可再次添油
router.post('/add-oil/:buddhaId', auth, async (req, res) => {
  const buddhaId = parseInt(req.params.buddhaId);
  
  const buddha = get('SELECT * FROM buddhas WHERE id = ?', [buddhaId]);
  if (!buddha) {
    return res.json({ code: 404, message: '神佛不存在' });
  }
  
  buddha.isFree = !!buddha.isFree;
  
  const today = moment().format('YYYY-MM-DD');
  const now = new Date();
  const chanlinConfig = getConfig('chanlinConfig') || {};
  const options = (chanlinConfig.oil && chanlinConfig.oil.options) || chanlinConfigService.DEFAULT_OIL_OPTIONS;
  const duration = String((req.body || {}).duration || '1h');
  const opt = options.find(o => o.key === duration);
  if (!opt) {
    return res.json({ code: 400, message: '请选择供奉时长' });
  }
  const hours = chanlinConfigService.DURATION_HOURS[opt.key] || 1;

  // 非会员：一日 / 七日 / 四十九日不可选
  if (!req.user.isVip && opt.vipOnly) {
    return res.json({ code: 403, message: '开通会员解锁更长供奉时长', needVip: true, limitType: 'addOil' });
  }

  // 油灯仍在燃烧中（按上次供奉时长计算）
  const latestOil = get(`
    SELECT * FROM user_records 
    WHERE userId = ? AND buddhaId = ? AND type = 'addOil'
    ORDER BY createTime DESC
    LIMIT 1
  `, [req.user.id, buddhaId]);
  
  if (latestOil && moment(latestOil.createTime).add(recordHours(latestOil), 'hours').isAfter(moment())) {
    return res.json({ code: 400, message: '明灯还在点亮中，请稍后' });
  }

  // 非会员每日添油限1次（跨所有神佛全局计数），会员不限
  if (!req.user.isVip) {
    const oRow = get(`SELECT COUNT(*) AS cnt FROM user_records WHERE userId = ? AND type = 'addOil' AND date = ?`, [req.user.id, today]);
    if (oRow && oRow.cnt >= 1) {
      return res.json({ code: 403, message: '非会员每日明灯限1次，开通会员使用全部功能', needVip: true, limitType: 'addOil' });
    }
  }

  // 兑换宝石（一小时免费，其余按后台配置）
  const cost = Math.max(0, Number(opt.cost) || 0);
  if (cost > 0) {
    const balance = fortuneLedger.balance(req.user.id);
    if (balance < cost) {
      return res.json({ code: 400, message: `宝石不足，需要 ${cost} 宝石`, needFortune: true });
    }
  }
  
  // 记录添油（extra 保存本次供奉时长，用于计算燃烧状态与统计）
  const result = run(`
    INSERT INTO user_records (userId, buddhaId, type, count, date, createTime, extra)
    VALUES (?, ?, 'addOil', ?, ?, ?, ?)
  `, [req.user.id, buddhaId, hours, today, now.toISOString(), JSON.stringify({ duration: opt.key, hours })]);
  if (cost > 0) {
    fortuneLedger.record(req.user.id, 'expense', `明灯 · ${opt.label}`, cost, 'chanlin', result.lastInsertRowid);
  }
  
  // 检查是否触发彩蛋
  const egg = await checkEggTrigger(req.user, buddha, 'addOil', today);
  
  res.json({
    code: 200,
    message: latestOil ? '明灯成功' : '明灯成功',
    data: {
      isOilLit: true,
      oilTime: now.toISOString(),
      oilHours: hours,
      duration: opt.key,
      cost,
      balance: fortuneLedger.balance(req.user.id),
      egg
    }
  });
});

// 祈福
router.post('/pray/:buddhaId', auth, async (req, res) => {
  const buddhaId = parseInt(req.params.buddhaId);
  const { content } = req.body;
  
  if (!content || content.trim().length === 0) {
    return res.json({ code: 400, message: '请输入祈福内容' });
  }
  
  if (content.length > 50) {
    return res.json({ code: 400, message: '祈福内容不能超过50字' });
  }
  
  const buddha = get('SELECT * FROM buddhas WHERE id = ?', [buddhaId]);
  if (!buddha) {
    return res.json({ code: 404, message: '神佛不存在' });
  }
  
  // 祈福次数限制（按北京时间自然日）：非会员每日共 1 次（不区分佛像），超出弹窗引导开通会员；会员每日每个佛像 1 次
  const dayStart = new Date(fortuneTask.todayStr() + 'T00:00:00+08:00').toISOString();
  let prayedToday = { cnt: 0 };
  if (req.user.isVip) {
    prayedToday = get('SELECT COUNT(*) AS cnt FROM user_prayers WHERE userId = ? AND buddhaId = ? AND createTime >= ?', [req.user.id, buddhaId, dayStart]);
  } else {
    prayedToday = get('SELECT COUNT(*) AS cnt FROM user_prayers WHERE userId = ? AND createTime >= ?', [req.user.id, dayStart]);
  }
  if (prayedToday && prayedToday.cnt >= 1) {
    if (!req.user.isVip) {
      return res.json({ code: 403, message: '非会员每日可写 1 次心笺，开通会员每日可添加心笺', needVip: true, limitType: 'pray' });
    }
    return res.json({ code: 403, message: '今日心笺已完成，请明日再来哦', limitType: 'pray' });
  }
  
  // 内容安全检测（评论场景）
  const securityCheck = await checkTextContent(content, { userId: req.user.id, scene: 2 });
  if (!securityCheck.pass) {
    return res.json({ code: 400, message: securityCheck.message });
  }
  
  // 生成祝福语
  const blessing = '财者，养命之流泉，不争急缓，但问源头活不活；\n缘者，照影之明月，不求圆满，但问心镜亮不亮；\n健者，载道之轻舟，不惧风波，但问脊梁直不直。';
  
  // 保存祈福（category：按神佛名称归入禅林页的六个标签之一；isPublic：是否匿名同步到心笺墙，0 仅本人「我的心笺」可见）
  const now = new Date().toISOString();
  const isPublic = req.body.isPublic === false || req.body.isPublic === 0 ? 0 : 1;
  run(`
    INSERT INTO user_prayers (userId, buddhaId, buddhaName, buddhaImage, content, blessing, createTime, category, isPublic)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [req.user.id, buddhaId, buddha.name, buddha.image, content, blessing, now, getPrayerCategory(buddha.name), isPublic]);
  
  // 直接构造返回对象，避免last_insert_rowid()可能的问题
  const prayer = {
    userId: req.user.id,
    buddhaId: buddhaId,
    buddhaName: buddha.name,
    buddhaImage: buddha.image,
    content: content,
    blessing: blessing,
    createTime: now
  };
  
  res.json({
    code: 200,
    message: '祈福成功',
    data: prayer
  });
});

// 我的心愿：仅返回本人写下的心愿（含还愿状态、已许愿天数），另带 buddhaId 供佛像详情页筛选
router.get('/my-prayers', auth, async (req, res) => {
  const userId = req.user.id;
  
  backfillPrayerCategory();

  const likeCountSql = '(SELECT COUNT(*) FROM prayer_likes l WHERE l.prayerId = p.id)';
  const rows = query(`
    SELECT p.id, p.buddhaId, p.category, p.content, p.createTime, p.status,
      p.fulfillWays, p.fulfillContent, p.fulfillTime,
      ${likeCountSql} AS likes,
      EXISTS(SELECT 1 FROM prayer_likes l WHERE l.prayerId = p.id AND l.userId = ?) AS liked
    FROM user_prayers p
    WHERE p.userId = ?
    ORDER BY p.createTime DESC
    LIMIT 100
  `, [userId, userId]);

  const list = rows.map(toMyPrayerItem);
  res.json({
    code: 200,
    data: {
      total: list.length,
      prayingCount: list.filter(item => item.status === 'praying').length,
      fulfilledCount: list.filter(item => item.status === 'fulfilled').length,
      list
    }
  });
});

// 心愿卡片数据：祈愿中 / 圆满、已许愿天数（按北京时间自然日，当天为第 1 天）
function toMyPrayerItem(row) {
  const fulfilled = row.status === 'fulfilled';
  let ways = [];
  try { ways = JSON.parse(row.fulfillWays || '[]'); } catch (e) { ways = []; }
  const startDay = beijingDayKey(row.createTime);
  const todayKey = beijingDayKey(moment());
  const days = moment(todayKey, 'YYYY-MM-DD').diff(moment(startDay, 'YYYY-MM-DD'), 'days') + 1;
  return {
    id: row.id,
    buddhaId: row.buddhaId,
    cat: row.category,
    content: row.content,
    likes: row.likes || 0,
    liked: !!row.liked,
    time: formatPrayerTime(row.createTime),
    // 创建时间（北京时间，年月日时分秒），供「我的心笺」卡片右上角展示
    fullTime: moment(row.createTime).isValid() ? moment(row.createTime).utcOffset(480).format('YYYY-MM-DD HH:mm:ss') : '',
    status: fulfilled ? 'fulfilled' : 'praying',
    days: Math.max(1, days),
    fulfillWays: ways,
    fulfillContent: fulfilled ? (row.fulfillContent || '') : '',
    fulfillTime: fulfilled ? (row.fulfillTime || '') : ''
  };
}

// 还愿：记录还愿方式（可多选：worship 礼拜一次 / lamp 点一盏灯）与感恩的话，心愿转为「圆满」
router.post('/my-prayers/fulfill/:id', auth, async (req, res) => {
  const prayerId = parseInt(req.params.id);
  const prayer = get('SELECT * FROM user_prayers WHERE id = ?', [prayerId]);
  if (!prayer || prayer.userId !== req.user.id) {
    return res.json({ code: 404, message: '心笺不存在' });
  }
  if (prayer.status === 'fulfilled') {
    return res.json({ code: 400, message: '这个心笺已经如愿了' });
  }

  const rawWays = Array.isArray((req.body || {}).ways) ? req.body.ways : [];
  const ways = FULFILL_WAYS.filter(w => rawWays.indexOf(w.key) > -1).map(w => w.key);
  if (!ways.length) {
    return res.json({ code: 400, message: '请选择还愿方式' });
  }
  const content = String((req.body || {}).content || '').trim();
  if (content.length > 100) {
    return res.json({ code: 400, message: '感恩的话不能超过100字' });
  }
  if (content) {
    const securityCheck = await checkTextContent(content, { userId: req.user.id, scene: 2 });
    if (!securityCheck.pass) {
      return res.json({ code: 400, message: securityCheck.message });
    }
  }

  const now = new Date().toISOString();
  run(`
    UPDATE user_prayers SET status = 'fulfilled', fulfillWays = ?, fulfillContent = ?, fulfillTime = ? WHERE id = ?
  `, [JSON.stringify(ways), content, now, prayerId]);

  const updated = get('SELECT * FROM user_prayers WHERE id = ?', [prayerId]);
  res.json({ code: 200, message: '还愿成功', data: toMyPrayerItem(Object.assign({}, updated, { likes: 0, liked: false })) });
});

// 删除我的心笺：仅本人可删；同步删除该心笺的随喜记录，心笺墙 / 祈福墙中的卡片随之消失
router.delete('/my-prayers/:id', auth, async (req, res) => {
  const prayerId = Number(req.params.id);
  if (!prayerId) {
    return res.json({ code: 400, message: '参数错误' });
  }

  const prayer = get('SELECT id, userId FROM user_prayers WHERE id = ?', [prayerId]);
  if (!prayer) {
    return res.json({ code: 404, message: '心笺不存在' });
  }
  if (prayer.userId !== req.user.id) {
    return res.json({ code: 403, message: '无权删除该心笺' });
  }

  run('DELETE FROM prayer_likes WHERE prayerId = ?', [prayerId]);
  run('DELETE FROM user_prayers WHERE id = ?', [prayerId]);
  res.json({ code: 200, message: '删除成功' });
});

// 还愿方式（与小程序「我的祈愿」还愿弹窗一致）
const FULFILL_WAYS = [
  { key: 'worship', label: '礼拜一次' },
  { key: 'lamp', label: '点一盏灯' }
];

// 禅林页「祈福墙」：取祈福墙中随喜最多的 2 条心愿（全部用户，匿名展示）
router.get('/prayers', auth, async (req, res) => {
  const userId = req.user.id;

  backfillPrayerCategory();

  const likeCountSql = '(SELECT COUNT(*) FROM prayer_likes l WHERE l.prayerId = p.id)';
  const rows = query(`
    SELECT p.id, p.category, p.content, p.createTime,
      ${likeCountSql} AS likes,
      EXISTS(SELECT 1 FROM prayer_likes l WHERE l.prayerId = p.id AND l.userId = ?) AS liked
    FROM user_prayers p
    WHERE p.isPublic = 1
    ORDER BY ${likeCountSql} DESC, p.createTime DESC
    LIMIT 2
  `, [userId]);

  res.json({
    code: 200,
    data: rows.map(row => ({
      id: row.id,
      cat: row.category,
      content: row.content,
      likes: row.likes || 0,
      liked: !!row.liked,
      time: formatPrayerTime(row.createTime)
    }))
  });
});

// 佛像详情页「心愿滚动条」：祈福墙最新的 10 条心愿（全部用户，匿名展示，不需要登录）
router.get('/prayers/latest', (req, res) => {
  const rows = query(`
    SELECT id, content, createTime
    FROM user_prayers
    WHERE content IS NOT NULL AND TRIM(content) <> '' AND isPublic = 1
    ORDER BY createTime DESC, id DESC
    LIMIT 10
  `);
  res.json({
    code: 200,
    data: rows.map(row => ({ id: row.id, content: row.content }))
  });
});

// ---------- 祈福墙（所有用户的心愿，匿名展示） ----------
// 心愿分类：与禅林页的六个标签一致（平安/健康/财运/学业/事业/姻缘），按神佛名称关键词推导；
// 匹配不到的心愿归入「其他」，只在「全部」里展示
const PRAYER_CATEGORIES = [
  { id: '平安', keys: ['观世音', '观音', '阿弥陀'] },
  { id: '健康', keys: ['药师'] },
  { id: '财运', keys: ['财神', '赵公明'] },
  { id: '学业', keys: ['文殊'] },
  { id: '事业', keys: ['地藏', '普贤'] },
  { id: '姻缘', keys: ['月老'] }
];

function getPrayerCategory(buddhaName) {
  const name = buddhaName || '';
  const hit = PRAYER_CATEGORIES.find(c => c.keys.some(k => name.indexOf(k) > -1));
  return hit ? hit.id : '其他';
}

// 旧心愿分类补齐 / 纠正：没有分类、仍是旧标签「家人」或按新规则可归类的「其他」，按神佛名称重算
function backfillPrayerCategory() {
  const rows = query("SELECT id, buddhaName FROM user_prayers WHERE category IS NULL OR category = '家人' OR category = '其他'");
  rows.forEach(row => {
    const category = getPrayerCategory(row.buddhaName);
    run('UPDATE user_prayers SET category = ? WHERE id = ?', [category, row.id]);
  });
}

// 心愿创建时间（UTC）按北京时间取「当天」的日期串
function beijingDayKey(value) {
  return moment(value).utcOffset(480).format('YYYY-MM-DD');
}

// 祈福墙卡片上的相对时间
function formatPrayerTime(createTime) {
  const t = moment(createTime);
  if (!t.isValid()) return '';
  const diff = moment().diff(t, 'seconds');
  if (diff < 60) return '刚刚';
  if (diff < 3600) return Math.floor(diff / 60) + '分钟前';
  if (diff < 86400) return Math.floor(diff / 3600) + '小时前';
  if (diff < 172800) return '昨天';
  return t.utcOffset(480).format('M月D日');
}

// 祈福墙列表：cat=分类（全部时不限），sort=latest|likes，offset=分页游标
router.get('/prayer-wall', auth, async (req, res) => {
  const userId = req.user.id;
  const cat = String(req.query.cat || '全部').trim();
  const sort = req.query.sort === 'likes' ? 'likes' : 'latest';
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  // 每页固定返回 10 条，客户端滑到底部按 offset 追加请求下一页
  const limit = 10;

  backfillPrayerCategory();

  const params = [userId, userId];
  // 只展示同步到心笺墙的心笺（isPublic = 1）；cat=分类（全部时不限）
  let where = 'WHERE p.isPublic = 1';
  if (cat !== '全部') {
    where += ' AND p.category = ?';
    params.push(cat);
  }

  const likeCountSql = '(SELECT COUNT(*) FROM prayer_likes l WHERE l.prayerId = p.id)';
  const orderSql = sort === 'likes'
    ? `${likeCountSql} DESC, p.createTime DESC`
    : 'p.createTime DESC';

  const rows = query(`
    SELECT p.id, p.category, p.content, p.createTime, p.status,
      (p.userId = ?) AS mine,
      ${likeCountSql} AS likes,
      EXISTS(SELECT 1 FROM prayer_likes l WHERE l.prayerId = p.id AND l.userId = ?) AS liked
    FROM user_prayers p
    ${where}
    ORDER BY ${orderSql}
    LIMIT ? OFFSET ?
  `, params.concat([limit, offset]));

  // 今日许愿人数：按北京时间当天，去重统计
  const todayKey = beijingDayKey(moment());
  const recent = query(`SELECT userId, createTime FROM user_prayers WHERE createTime >= ?`,
    [moment().utcOffset(480).subtract(3, 'days').startOf('day').toISOString()]);
  const todayCount = new Set(
    recent.filter(r => beijingDayKey(r.createTime) === todayKey).map(r => r.userId)
  ).size;

  const myCountRow = get('SELECT COUNT(*) AS cnt FROM user_prayers WHERE userId = ?', [userId]);

  res.json({
    code: 200,
    data: {
      todayCount,
      myCount: myCountRow ? myCountRow.cnt : 0,
      hasMore: rows.length >= limit,
      list: rows.map(row => ({
        id: row.id,
        cat: row.category,
        content: row.content,
        likes: row.likes || 0,
        liked: !!row.liked,
        mine: !!row.mine,
        // 已还愿的心愿：祈福墙卡片右上角展示「已圆满」印章
        status: row.status || 'praying',
        time: formatPrayerTime(row.createTime)
      }))
    }
  });
});

// 随喜 / 取消随喜（每人每条心愿最多记一次）
router.post('/prayer-wall/like/:id', auth, async (req, res) => {
  const userId = req.user.id;
  const prayerId = Number(req.params.id);
  if (!prayerId) {
    return res.json({ code: 400, message: '参数错误' });
  }

  const prayer = get('SELECT id FROM user_prayers WHERE id = ?', [prayerId]);
  if (!prayer) {
    return res.json({ code: 404, message: '心笺不存在' });
  }

  const existing = get('SELECT id FROM prayer_likes WHERE prayerId = ? AND userId = ?', [prayerId, userId]);
  let liked;
  if (existing) {
    run('DELETE FROM prayer_likes WHERE id = ?', [existing.id]);
    liked = false;
  } else {
    run('INSERT INTO prayer_likes (prayerId, userId, createTime) VALUES (?, ?, ?)',
      [prayerId, userId, new Date().toISOString()]);
    liked = true;
  }

  const countRow = get('SELECT COUNT(*) AS cnt FROM prayer_likes WHERE prayerId = ?', [prayerId]);

  res.json({
    code: 200,
    data: { id: prayerId, liked, likes: countRow ? countRow.cnt : 0 }
  });
});

// 检查彩蛋触发
async function checkEggTrigger(user, buddha, action, today) {
  const dbg = (step, extra) => console.log(`[彩蛋诊断] 神佛=${buddha && buddha.name}(${buddha && buddha.id}) 动作=${action} ${step}`, extra === undefined ? '' : JSON.stringify(extra))
  dbg('入参', { eggEnabled: buddha.eggEnabled, eggCycle: buddha.eggCycle, eggDate: buddha.eggDate, eggContentType: buddha.eggContentType, today, serverWeekday: moment().isoWeekday() })
  if (!buddha.eggEnabled) { dbg('→未触发：彩蛋开关关闭'); return null; }
  
  // 检查今天是否已经触发过彩蛋
  const todayEgg = get(`
    SELECT * FROM user_fukas 
    WHERE userId = ? AND buddhaId = ? AND date = ?
    LIMIT 1
  `, [user.id, buddha.id, today]);
  
  if (todayEgg) { dbg('→未触发：该神佛今日已出过'); return null; }
  
  // 检查时间是否符合：周循环 / 月循环可配置多个日期，命中任意一个即触发
  const now = moment();
  const shouldTrigger = buddhaEgg.matches(buddha, now);
  
  if (!shouldTrigger) { dbg('→未触发：日期不匹配', { cycle: buddha.eggCycle, dates: buddhaEgg.toDateList(buddha.eggDate) }); return null; }
  dbg('→日期命中，准备生成');
  
  // 触发彩蛋：福卡图池取「福卡配置」里当前生效的普通 / 活动图池，每张等概率
  const { pool } = chanlinConfigService.fukaPool();
  const chanlinConfig = getConfig('chanlinConfig');
  const nowTime = new Date().toISOString();
  
  let eggData;
  
  if (buddha.eggContentType === 'fuka') {
    // 福卡 - 仅显示背景图
    if (!pool.length) {
      dbg('→未触发：福卡背景图池为空')
      return null
    }
    // 等概率随机一张福卡背景（每张概率 = 1/去重后图池数量）
    const bgUrl = chanlinConfigService.pickUniform(pool);
    if (!bgUrl) {
      dbg('→未触发：福卡背景图池为空')
      return null
    }

    const result = run(`
      INSERT INTO user_fukas (userId, buddhaId, buddhaName, buddhaImage, type, background, date, createTime)
      VALUES (?, ?, ?, ?, 'fuka', ?, ?, ?)
    `, [user.id, buddha.id, buddha.name, buddha.image, bgUrl, today, nowTime]);
    
    eggData = get('SELECT * FROM user_fukas WHERE id = ?', [result.lastInsertRowid]);
  } else {
    // 幸运数字
    const lottery = generateLotteryNumber();
    
    const result = run(`
      INSERT INTO user_fukas (userId, buddhaId, buddhaName, buddhaImage, type, background, lotteryType, numbers, date, createTime)
      VALUES (?, ?, ?, ?, 'lucky', ?, ?, ?, ?, ?)
    `, [user.id, buddha.id, buddha.name, buddha.image, chanlinConfig.luckyNumberBg, lottery.type, JSON.stringify(lottery.numbers), today, nowTime]);
    
    eggData = get('SELECT * FROM user_fukas WHERE id = ?', [result.lastInsertRowid]);
    if (eggData && eggData.numbers) {
      try {
        eggData.numbers = JSON.parse(eggData.numbers);
      } catch (e) {}
    }
  }
  
  dbg('→已生成彩蛋', { id: eggData && eggData.id, type: eggData && eggData.type })
  return eggData;
}

// 福德工具 - 木鱼/数珠/颂钵 敲击记录
router.post('/fude/record', auth, async (req, res) => {
  const { type, count = 1 } = req.body;
  const today = moment().format('YYYY-MM-DD');
  
  // 非会员不能使用福德工具
  if (!req.user.isVip) {
    return res.json({ code: 403, message: '请开通会员后使用福德工具', needVip: true });
  }
  
  // 查找今天的记录
  let record = get(`
    SELECT * FROM user_records 
    WHERE userId = ? AND type = ? AND date = ?
    LIMIT 1
  `, [req.user.id, `fude_${type}`, today]);
  
  let todayCount = count;
  let totalCount = count;
  
  if (record) {
    // 更新今天的记录
    const newCount = (record.count || 0) + count;
    run('UPDATE user_records SET count = ? WHERE id = ?', [newCount, record.id]);
    todayCount = newCount;
  } else {
    // 新增今天的记录
    run(`
      INSERT INTO user_records (userId, type, count, date, createTime)
      VALUES (?, ?, ?, ?, ?)
    `, [req.user.id, `fude_${type}`, count, today, new Date().toISOString()]);
    todayCount = count;
  }
  
  // 计算总次数
  const totalResult = get(`
    SELECT SUM(count) as total FROM user_records 
    WHERE userId = ? AND type = ?
  `, [req.user.id, `fude_${type}`]);
  
  totalCount = totalResult ? (totalResult.total || 0) : 0;
  
  res.json({
    code: 200,
    data: {
      todayCount,
      totalCount
    }
  });
});

// 获取福德工具统计
router.get('/fude/record/:type', auth, async (req, res) => {
  const { type } = req.params;
  const today = moment().format('YYYY-MM-DD');
  
  // 今天的次数
  const todayRecord = get(`
    SELECT count FROM user_records 
    WHERE userId = ? AND type = ? AND date = ?
    LIMIT 1
  `, [req.user.id, `fude_${type}`, today]);
  
  // 总次数
  const totalResult = get(`
    SELECT SUM(count) as total FROM user_records 
    WHERE userId = ? AND type = ?
  `, [req.user.id, `fude_${type}`]);
  
  res.json({
    code: 200,
    data: {
      todayCount: todayRecord ? (todayRecord.count || 0) : 0,
      totalCount: totalResult ? (totalResult.total || 0) : 0
    }
  });
});

module.exports = router;
