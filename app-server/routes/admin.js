const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const { get, query, run, getConfig, setConfig } = require('../config/db');
const multer = require('multer');
const { adminAuth } = require('../middleware/auth');
const fortuneTask = require('../services/fortuneTask');
const fortuneLedger = require('../services/fortuneLedger');
const meditationSounds = require('../services/meditationSounds');
const cosStorage = require('../services/cosStorage');
const chanlinConfigService = require('../services/chanlinConfig');
const membershipService = require('../services/membership');
const signTextService = require('../services/signText');
const buddhaEgg = require('../services/buddhaEgg');

// 管理员登录
router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    
    if (!username || !password) {
      return res.status(400).json({ code: 400, message: '请输入用户名和密码' });
    }
    
    const admin = get('SELECT * FROM admins WHERE username = ? AND password = ?', [username, password]);
    
    if (!admin) {
      return res.status(400).json({ code: 400, message: '用户名或密码错误' });
    }
    
    const token = jwt.sign({ adminId: admin.id }, process.env.JWT_SECRET, {
      expiresIn: '7d'
    });
    
    res.json({
      code: 200,
      data: {
        token,
        adminInfo: {
          id: admin.id,
          username: admin.username,
          nickname: admin.nickname
        }
      }
    });
  } catch (error) {
    console.error('管理员登录失败:', error);
    res.status(500).json({ code: 500, message: '登录失败' });
  }
});

// 数据统计（按北京时间自然日统计「今日」）
const BJ_OFFSET = 8 * 60 * 60 * 1000;
// 把时间字符串（ISO 或 SQLite datetime('now') 的 UTC 字符串）换成北京时间日期
function bjDate(value) {
  if (!value) return '';
  let s = String(value);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) s = s.replace(' ', 'T') + 'Z';
  const t = new Date(s).getTime();
  return isNaN(t) ? '' : new Date(t + BJ_OFFSET).toISOString().slice(0, 10);
}
// 去重用户数：rows 为含 userId 的记录，todayRow 可选（今日的记录）
function distinctUserCount(rows) {
  return new Set(rows.map(r => r.userId).filter(v => v !== null && v !== undefined)).size;
}
router.get('/statistics', adminAuth, async (req, res) => {
  const today = fortuneTask.todayStr();
  const isToday = (value) => bjDate(value) === today;

  // 1.1 / 1.2 用户：累计注册、今日进入小程序、今日新增 / 老用户
  const users = query('SELECT id, createTime, lastHomeAt FROM users WHERE isAdmin = 0');
  const todayVisitors = users.filter(u => isToday(u.lastHomeAt));
  const todayNewVisitors = todayVisitors.filter(u => isToday(u.createTime)).length;

  // 1.3 会员：累计 / 今日开通人数，累计 / 今日支付金额（已支付订单，含支付开通与邀请开通）
  const paidOrders = query("SELECT userId, price, payTime, createTime FROM orders WHERE status = 1 AND (type = 'member' OR type = 'vip_year' OR type = 'invite_member')");
  const paidToday = paidOrders.filter(o => isToday(o.payTime || o.createTime));
  const sum = (list) => Math.round(list.reduce((s, o) => s + (Number(o.price) || 0), 0) * 100) / 100;

  // 1.4 丰碑：添加卡片人数、成功邀请家人的卡片数、点烛 / 献花人数
  const monumentUsers = query('SELECT userId FROM monuments');
  // 家人邀请功能尚未接入，暂无数据
  const invitedFamilyCards = 0;
  const candleRows = query("SELECT userId, date FROM user_records WHERE type = 'lightCandle'");
  const flowerRows = query("SELECT userId, date FROM user_records WHERE type = 'offerFlower'");

  // 1.5 宝石任务：做任务领取宝石的用户（不含 0 点自动发放的会员每日宝石）
  const taskRows = query("SELECT userId, date FROM fortune_task_records WHERE taskKey != 'vipDaily'");

  // 1.6 私语：累计 / 今日添加人数、卡片总数、三种心情数量
  const siyuRows = query('SELECT userId, mood, createTime FROM siyu');

  // 1.7 禅林添油人数
  const oilRows = query("SELECT userId, date FROM user_records WHERE type = 'addOil'");

  // 1.8 祈愿墙：心愿总数、今日新增
  const prayerRows = query('SELECT createTime FROM user_prayers');

  // 1.9 页面访问：佛历、安寝（新版本小程序上线后开始记录）
  const visitRows = query('SELECT userId, page, date FROM page_visits');
  const visitStat = (page) => {
    const rows = visitRows.filter(r => r.page === page);
    return { total: distinctUserCount(rows), today: distinctUserCount(rows.filter(r => r.date === today)) };
  };

  // 2.0 释归：累计 / 今日放生人数，累计 / 今日放生次数
  const releaseRows = query('SELECT userId, date, count FROM release_records WHERE count > 0');
  const releaseToday = releaseRows.filter(r => r.date === today);
  const sumCount = (list) => list.reduce((s, r) => s + (Number(r.count) || 0), 0);

  // 2.1 宝石统计：累计 / 今日发放的宝石（做任务领取 + 宝石充值 + 后台手动发放；不含会员每日自动发放与修复失败退还）
  const grantedRows = query("SELECT amount, createTime FROM fortune_records WHERE type = 'income' AND refType IN ('task', 'recharge', 'manual')");
  const grantedToday = grantedRows.filter(r => isToday(r.createTime));
  const sumAmount = (list) => list.reduce((s, r) => s + (Number(r.amount) || 0), 0);

  // 2.2 老照片修复：累计 / 今日修复次数（照片修复与照片上色都计入）
  const restoreRows = query('SELECT createTime FROM restore_records WHERE deleted = 0');
  const restoreToday = restoreRows.filter(r => isToday(r.createTime));

  res.json({
    code: 200,
    data: {
      date: today,
      user: {
        total: users.length,
        todayVisitors: todayVisitors.length,
        todayNew: todayNewVisitors,
        todayOld: todayVisitors.length - todayNewVisitors
      },
      member: {
        totalUsers: distinctUserCount(paidOrders),
        todayUsers: distinctUserCount(paidToday),
        totalAmount: sum(paidOrders),
        todayAmount: sum(paidToday)
      },
      monument: {
        cardUsers: distinctUserCount(monumentUsers),
        invitedFamilyCards,
        candleUsers: distinctUserCount(candleRows),
        todayCandleUsers: distinctUserCount(candleRows.filter(r => r.date === today)),
        flowerUsers: distinctUserCount(flowerRows),
        todayFlowerUsers: distinctUserCount(flowerRows.filter(r => r.date === today))
      },
      task: {
        totalUsers: distinctUserCount(taskRows),
        todayUsers: distinctUserCount(taskRows.filter(r => r.date === today))
      },
      fortune: {
        totalGranted: sumAmount(grantedRows),
        todayGranted: sumAmount(grantedToday)
      },
      restore: {
        totalCount: restoreRows.length,
        todayCount: restoreToday.length
      },
      siyu: {
        totalUsers: distinctUserCount(siyuRows),
        todayUsers: distinctUserCount(siyuRows.filter(r => isToday(r.createTime))),
        cards: siyuRows.length,
        happy: siyuRows.filter(r => r.mood === 'happy').length,
        sad: siyuRows.filter(r => r.mood === 'sad').length,
        calm: siyuRows.filter(r => r.mood === 'calm').length
      },
      oil: {
        totalUsers: distinctUserCount(oilRows),
        todayUsers: distinctUserCount(oilRows.filter(r => r.date === today))
      },
      prayer: {
        total: prayerRows.length,
        today: prayerRows.filter(r => isToday(r.createTime)).length
      },
      page: {
        calendar: visitStat('calendar'),
        sleep: visitStat('sleep')
      },
      release: {
        totalUsers: distinctUserCount(releaseRows),
        todayUsers: distinctUserCount(releaseToday),
        totalCount: sumCount(releaseRows),
        todayCount: sumCount(releaseToday)
      }
    }
  });
});

// 获取用户列表
router.get('/users', adminAuth, async (req, res) => {
  const users = query(`
    SELECT id, nickname, avatar, isVip, vipExpireTime, totalWorshipDays, createTime, lastHomeAt
    FROM users 
    WHERE isAdmin = 0 
    ORDER BY createTime DESC
  `);
  
  // 转换布尔值
  const result = users.map(u => ({
    ...u,
    isVip: !!u.isVip
  }));
  
  res.json({ code: 200, data: result });
});

// 手动发放宝石：按用户 ID 发放指定数量（记一条收入明细，宝石明细里显示「后台手动发放」）
router.post('/users/:id/grant-fortune', adminAuth, async (req, res) => {
  const userId = Number(req.params.id);
  const amount = Math.floor(Number(req.body && req.body.amount));
  if (!Number.isInteger(userId) || userId <= 0) {
    return res.json({ code: 400, message: '请输入有效的用户 ID' });
  }
  // 必须是已存在的用户，避免发放到不存在的 ID 上
  const user = get('SELECT id, nickname FROM users WHERE id = ?', [userId]);
  if (!user) {
    return res.json({ code: 400, message: '用户 ID ' + userId + ' 不存在，请核对后重试' });
  }
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) {
    return res.json({ code: 400, message: '宝石必须是 1 到 100000 之间的整数' });
  }
  const saved = fortuneLedger.record(userId, 'income', '后台手动发放', amount, 'manual', null);
  if (!saved) {
    return res.status(500).json({ code: 500, message: '发放失败，请稍后再试' });
  }
  const balance = fortuneLedger.balance(userId);
  console.log('后台手动发放宝石: 用户', userId, '发放', amount, '余额', balance);
  res.json({ code: 200, message: '发放成功', data: { userId, nickname: user.nickname || '', amount, balance } });
});

// 会员支付/开通记录列表
router.get('/member-orders', adminAuth, async (req, res) => {
  // 查询所有会员相关订单（支付开通 + 邀请开通 + 虚拟支付开通）
  const orders = query(`
    SELECT * FROM orders 
    WHERE type = 'member' OR type = 'invite_member' OR type = 'vip_year'
    ORDER BY payTime DESC, createTime DESC
  `);
  
  const result = orders.map(order => {
    // 找到对应用户
    const user = get('SELECT * FROM users WHERE id = ?', [order.userId]);
    const isUserDeleted = !user; // 用户是否已注销
    // 开通时对应的会员等级（旧订单未记录，按当时的等级「一年」展示）
    let vipLevel = '';
    if (order.type === 'invite_member') {
      vipLevel = '邀请开通 · ' + membershipService.levelText(order);
    } else {
      vipLevel = membershipService.levelText(order);
    }
    
    // 计算会员剩余时长
    let remainDays = '已过期';
    if (isUserDeleted) {
      remainDays = '已注销';
    } else if (user) {
      if (!user.vipExpireTime && user.isVip) {
        remainDays = '永久';
      } else if (user.vipExpireTime && new Date(user.vipExpireTime).getFullYear() >= 2099) {
        // 永久会员：到期时间固定 2099 年 1 月 1 日
        remainDays = '永久';
      } else if (user.vipExpireTime) {
        const expireTime = new Date(user.vipExpireTime);
        const now = new Date();
        const diff = expireTime - now;
        if (diff > 0) {
          const days = Math.ceil(diff / (1000 * 60 * 60 * 24));
          remainDays = `剩余${days}天`;
        } else {
          remainDays = '已过期';
        }
      }
    }
    
    // 状态文本
    let statusText = '';
    if (order.type === 'invite_member') {
      statusText = '邀请会员';
    } else if (order.type === 'vip_year') {
      // 虚拟支付订单
      if (order.status === 0) statusText = '待支付';
      else if (order.status === 1) statusText = '已支付';
      else if (order.status === -1) statusText = '已取消';
    } else {
      // 普通支付订单
      if (order.status === 0) statusText = '待支付';
      else if (order.status === 1) statusText = '已支付';
      else if (order.status === -1) statusText = '已取消';
    }
    
    // 格式化时间（UTC转北京时间，+8小时）
    const formatTime = (utcTime) => {
      if (!utcTime) return '';
      const date = new Date(utcTime);
      // 加8小时转成北京时间
      date.setHours(date.getHours() + 8);
      const y = date.getFullYear();
      const m = String(date.getMonth() + 1).padStart(2, '0');
      const d = String(date.getDate()).padStart(2, '0');
      const h = String(date.getHours()).padStart(2, '0');
      const min = String(date.getMinutes()).padStart(2, '0');
      const s = String(date.getSeconds()).padStart(2, '0');
      return `${y}-${m}-${d} ${h}:${min}:${s}`;
    };
    
    return {
      id: order.id,
      userId: order.userId,
      nickname: user ? user.nickname : (order.nickname || '已注销用户'), // 用户存在用用户昵称，不存在用订单里的昵称
      avatar: user ? user.avatar : '',
      orderNo: order.type === 'invite_member' ? '' : order.id, // 邀请会员订单号为空
      payTime: formatTime(order.payTime || order.createTime),
      status: order.status,
      statusText,
      price: order.type === 'invite_member' ? '' : (order.price ? order.price.toFixed(2) : '0.00'), // 邀请会员金额为空
      type: order.type,
      vipLevel,
      remainDays
    };
  });
  
  res.json({ code: 200, data: result });
});

// 获取反馈列表
router.get('/feedbacks', adminAuth, async (req, res) => {
  const feedbacks = query('SELECT * FROM feedbacks ORDER BY createTime DESC');
  
  // 解析images字段
  const result = feedbacks.map(f => ({
    ...f,
    images: f.images ? JSON.parse(f.images) : [],
    status: !!f.status
  }));
  
  res.json({ code: 200, data: result });
});

// 获取首页配置
router.get('/home-config', adminAuth, async (req, res) => {
  // 复制一份再处理，避免改动配置对象本身
  const config = Object.assign({}, getConfig('homeConfig') || {});
  // 兼容旧数据：确保佛历功能存在
  let functions = config.functions || [];
  const hasCalendar = functions.some(f => f.name === '佛历' || f.path === '/pages/calendar/index');
  if (!hasCalendar) {
    const meditationIndex = functions.findIndex(f => f.name === '冥想' || f.path === '/pages/meditation/index');
    const calendarItem = { id: 4, icon: 'https://picsum.photos/id/1063/100/100', name: '佛历', path: '/pages/calendar/index' };
    if (meditationIndex > -1) {
      functions.forEach((f, i) => {
        if (i >= meditationIndex) f.id = i + 2;
      });
      functions.splice(meditationIndex, 0, calendarItem);
    } else {
      functions.push(calendarItem);
    }
    config.functions = functions;
  }
  // 兼容旧数据：确保菩提树功能存在
  const hasBodhi = functions.some(f => f.name === '菩提树' || f.path === '/pages/bodhi/index');
  if (!hasBodhi) {
    const maxId = functions.reduce((max, f) => Math.max(max, f.id || 0), 0);
    functions.push({ id: maxId + 1, icon: 'https://picsum.photos/id/1064/100/100', name: '菩提树', path: '/pages/bodhi/index' });
    config.functions = functions;
  }
  // 兼容旧数据：确保莲池功能存在
  const hasLotus = functions.some(f => f.name === '莲池' || f.path === '/pages/lotus/index');
  if (!hasLotus) {
    const maxId = functions.reduce((max, f) => Math.max(max, f.id || 0), 0);
    functions.push({ id: maxId + 1, icon: 'https://picsum.photos/id/1065/100/100', name: '莲池', path: '/pages/lotus/index' });
    config.functions = functions;
  }
  // 兼容旧数据：确保放生功能存在
  const hasRelease = functions.some(f => f.name === '放生' || f.path === '/pages/release/index');
  if (!hasRelease) {
    const maxId = functions.reduce((max, f) => Math.max(max, f.id || 0), 0);
    functions.push({ id: maxId + 1, icon: 'https://picsum.photos/id/1066/100/100', name: '放生', path: '/pages/release/index' });
    config.functions = functions;
  }
  // 兼容旧数据：确保私语功能存在（替代原纪念日）
  const hasSiyu = functions.some(f => f.name === '私语' || f.path === '/pages/siyu/index');
  if (!hasSiyu) {
    const maxId = functions.reduce((max, f) => Math.max(max, f.id || 0), 0);
    functions.push({ id: maxId + 1, icon: 'https://picsum.photos/id/1067/100/100', name: '私语', path: '/pages/siyu/index' });
    config.functions = functions;
  }
  // 兼容旧数据：确保首页卡片背景图与底部功能卡片的配置存在
  config.cardBgs = Object.assign({ fude: '', siyu: '', restore: '' }, config.cardBgs || {});
  if (!Array.isArray(config.tools)) config.tools = [];
  const TOOL_DEFAULTS = [
    { icon: '📅', name: '佛历 · 今日斋日', bg: '' },
    { icon: '🌙', name: '安寝 · 白噪音', bg: '' },
    { icon: '🐟', name: '释归 · 云放生', bg: '' }
  ];
  for (let i = 0; i < 3; i++) {
    if (!config.tools[i] || typeof config.tools[i] !== 'object') config.tools[i] = TOOL_DEFAULTS[i];
  }
  config.tools = config.tools.slice(0, 3);
  // 香炉图片：全佛像详情页通用
  if (typeof config.incenseImage !== 'string') config.incenseImage = '';
  // 兼容旧数据：常规 Banner 可配置多个；活动 Banner 与签到福卡掉落日期默认为空
  config.banners = Array.isArray(config.banners) ? config.banners : [];
  config.activityBanners = Array.isArray(config.activityBanners) ? config.activityBanners : [];
  config.fukaDropDates = Array.isArray(config.fukaDropDates) ? config.fukaDropDates : [];
  // 宝石兑换比例：未配置时给默认值，后台显示 10
  const rate = Number(config.fortuneRate);
  config.fortuneRate = Number.isFinite(rate) && rate > 0 ? rate : 10;
  // 老照片修复消耗宝石：免费额度用完后，兑换 1 次修复需要的宝石，未配置时默认 50
  const restoreCost = Number(config.restoreFortuneCost);
  config.restoreFortuneCost = Number.isInteger(restoreCost) && restoreCost > 0 ? restoreCost : 50;
  // 签到「每日一语」文件：只下发共几行 / 今日第几行 / 今日文案，完整内容由上传接口维护
  config.signTextMeta = signTextService.meta(config.signText);
  delete config.signText;
  res.json({ code: 200, data: config });
});

// 保存首页配置
router.post('/home-config', adminAuth, async (req, res) => {
  const body = req.body || {};
  // 常规 Banner 可配置多个；签到福卡掉落日期最多 15 个，重复的日期只保留一个
  if (!Array.isArray(body.banners)) body.banners = [];
  if (Array.isArray(body.fukaDropDates)) {
    body.fukaDropDates = body.fukaDropDates.map(d => String(d).slice(0, 10)).filter((d, i, arr) => /^\d{4}-\d{2}-\d{2}$/.test(d) && arr.indexOf(d) === i).slice(0, 15);
  }
  // 宝石兑换比例：1 元兑换多少宝石，必须是大于 0 的数字（最多两位小数），不合法时保留原配置
  const rate = Number(body.fortuneRate);
  if (Number.isFinite(rate) && rate > 0) {
    body.fortuneRate = Math.round(rate * 100) / 100;
  } else {
    body.fortuneRate = (getConfig('homeConfig') || {}).fortuneRate || 10;
  }
  // 老照片修复消耗宝石：正整数（最多 100000），不合法时保留原配置（默认 50）
  const restoreCost = Math.floor(Number(body.restoreFortuneCost));
  if (Number.isFinite(restoreCost) && restoreCost > 0 && restoreCost <= 100000) {
    body.restoreFortuneCost = restoreCost;
  } else {
    body.restoreFortuneCost = (getConfig('homeConfig') || {}).restoreFortuneCost || 50;
  }
  // 签到「每日一语」文件内容只通过上传 / 删除接口维护，保存首页配置时保留服务器上的现有内容
  body.signText = (getConfig('homeConfig') || {}).signText || null;
  setConfig('homeConfig', body);
  res.json({ code: 200, message: '保存成功' });
});

// 签到「每日一语」文件只允许 txt 格式，单个最大 1MB
const signTextUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/\.txt$/i.test(file.originalname)) return cb(null, true);
    cb(new Error('只支持 txt 格式文件'));
  }
});

// 上传签到「每日一语」txt 文件：一行展示一天，从上传当天起按行顺序每天切换一行，取完后循环
router.post('/sign-text/upload', adminAuth, (req, res, next) => {
  signTextUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE' ? '文件不能超过 1MB' : (err.message || '上传失败');
    return res.status(400).json({ code: 400, message });
  });
}, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ code: 400, message: '请选择要上传的 txt 文件' });
  }
  try {
    const lines = signTextService.parseText(req.file.buffer);
    if (!lines.length) {
      return res.status(400).json({ code: 400, message: '文件内容为空，请一行写入一条文案' });
    }
    const config = getConfig('homeConfig') || {};
    const signText = {
      lines,
      startDate: signTextService.dateStr(Date.now()),
      updatedAt: new Date().toISOString()
    };
    setConfig('homeConfig', Object.assign({}, config, { signText }));
    res.json({ code: 200, message: '上传成功', data: signTextService.meta(signText) });
  } catch (error) {
    res.status(500).json({ code: 500, message: error.message || '上传失败' });
  }
});

// 删除签到「每日一语」文件：删除后小程序展示默认文案
router.delete('/sign-text', adminAuth, (req, res) => {
  try {
    const config = Object.assign({}, getConfig('homeConfig') || {});
    delete config.signText;
    setConfig('homeConfig', config);
    res.json({ code: 200, message: '已删除' });
  } catch (error) {
    res.status(500).json({ code: 500, message: error.message || '删除失败' });
  }
});

// 首页卡片背景图只允许上传图片文件，单个最大 5MB
const homeImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (cosStorage.imageExt(file.originalname)) return cb(null, true);
    cb(new Error('只支持 PNG、JPG、WEBP、GIF 格式的图片'));
  }
});

// 上传首页卡片背景图到存储桶 new_liruo 目录，返回图片地址；保存配置时填入对应卡片
router.post('/home-images/upload', adminAuth, (req, res, next) => {
  homeImageUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE' ? '图片不能超过 5MB' : (err.message || '上传失败');
    res.status(400).json({ code: 400, message });
  });
}, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ code: 400, message: '请选择要上传的图片' });
  }
  try {
    const result = await cosStorage.uploadImage({ buffer: req.file.buffer, filename: req.file.originalname });
    res.json({ code: 200, message: '上传成功', data: { url: result.url } });
  } catch (error) {
    res.status(500).json({ code: 500, message: error.message || '上传失败' });
  }
});

// 上传福卡图片到存储桶 fuka 目录（后台「福卡配置」批量上传使用），返回图片地址
router.post('/fuka-images/upload', adminAuth, (req, res, next) => {
  homeImageUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE' ? '图片不能超过 5MB' : (err.message || '上传失败');
    res.status(400).json({ code: 400, message });
  });
}, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ code: 400, message: '请选择要上传的图片' });
  }
  try {
    const result = await cosStorage.uploadFukaImage({ buffer: req.file.buffer, filename: req.file.originalname });
    res.json({ code: 200, message: '上传成功', data: { url: result.url } });
  } catch (error) {
    res.status(500).json({ code: 500, message: error.message || '上传失败' });
  }
});

// 获取神佛列表
router.get('/buddhas', adminAuth, async (req, res) => {
  const buddhas = query('SELECT * FROM buddhas ORDER BY sort ASC');
  
  // 转换布尔值；彩蛋时间转成数组
  const result = buddhas.map(b => buddhaEgg.toApi(Object.assign({}, b, {
    isFree: !!b.isFree,
    eggEnabled: !!b.eggEnabled,
    status: !!b.status
  })));
  
  res.json({ code: 200, data: result });
});

// 保存神佛（神佛管理弹窗 / 禅林配置 · 佛像配置共用；不带 id 为新增）
router.post('/buddhas/save', adminAuth, async (req, res) => {
  const buddha = req.body || {};
  if (!String(buddha.name || '').trim()) {
    return res.status(400).json({ code: 400, message: '请填写佛像名' });
  }
  // 彩蛋：只有周 / 月循环，时间可多选（最多 7 天）；开关打开但未选时间时不生效
  const egg = buddhaEgg.normalize(buddha);
  const eggFields = ['eggEnabled', 'eggCycle', 'eggDate', 'eggContentType'];
  
  if (buddha.id) {
    // 更新
    const updates = [];
    const params = [];
    
    const fields = ['name', 'image', 'cardImage', 'lampImage', 'incenseImage', 'sort', 'isFree', 'status'].concat(eggFields);
    for (const field of fields) {
      const value = eggFields.indexOf(field) > -1 ? egg[field] : buddha[field];
      if (value !== undefined) {
        updates.push(`${field} = ?`);
        if (field === 'isFree' || field === 'eggEnabled' || field === 'status') {
          params.push(value ? 1 : 0);
        } else {
          params.push(value);
        }
      }
    }
    
    if (updates.length > 0) {
      params.push(buddha.id);
      run(`UPDATE buddhas SET ${updates.join(', ')} WHERE id = ?`, params);
    }
  } else {
    // 新增：排序默认放到最后
    const maxRow = get('SELECT MAX(sort) AS s FROM buddhas');
    run(`
      INSERT INTO buddhas (name, image, cardImage, lampImage, sort, isFree, eggEnabled, eggCycle, eggDate, eggContentType, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `, [
      String(buddha.name).trim(),
      buddha.image || '',
      buddha.cardImage || '',
      buddha.lampImage || '',
      buddha.sort || (maxRow ? (maxRow.s || 0) + 1 : 1),
      buddha.isFree ? 1 : 0,
      egg.eggEnabled,
      egg.eggCycle,
      egg.eggDate,
      egg.eggContentType
    ]);
  }
  
  res.json({ code: 200, message: '保存成功' });
});

// 删除神佛（神佛管理 / 禅林配置 · 佛像配置共用）
router.post('/buddhas/delete/:id', adminAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  if (!id) return res.status(400).json({ code: 400, message: '佛像不存在' });
  run('DELETE FROM buddhas WHERE id = ?', [id]);
  res.json({ code: 200, message: '删除成功' });
});

// 获取禅林配置
router.get('/chanlin-config', adminAuth, async (req, res) => {
  res.json({ code: 200, data: chanlinConfigService.normalizeChanlinConfig(getConfig('chanlinConfig'), query('SELECT id FROM buddhas').map(b => b.id)) });
});

// 保存禅林配置（禅林配置 / 禅林详情页配置 / 丰碑详情页配置 三个 tab 共用）
router.post('/chanlin-config', adminAuth, async (req, res) => {
  const buddhaIds = query('SELECT id FROM buddhas').map(b => b.id);
  const body = req.body || {};
  // 旧版「福卡背景图池」不再在后台展示，保存时沿用已保存的图池（新图池在「福卡配置」里维护）
  const prev = getConfig('chanlinConfig') || {};
  if (!Array.isArray(body.fukaBackgrounds) || !body.fukaBackgrounds.filter(Boolean).length) {
    body.fukaBackgrounds = prev.fukaBackgrounds || [];
  }
  setConfig('chanlinConfig', chanlinConfigService.normalizeChanlinConfig(body, buddhaIds));
  res.json({ code: 200, message: '保存成功' });
});

// 获取每日推荐
router.get('/recommends', adminAuth, async (req, res) => {
  const recommends = query('SELECT * FROM daily_recommend ORDER BY sort ASC');
  
  // 转换布尔值
  const result = recommends.map(r => ({
    ...r,
    status: !!r.status
  }));
  
  res.json({ code: 200, data: result });
});

// 保存每日推荐
router.post('/recommends/save', adminAuth, async (req, res) => {
  const recommend = req.body;
  
  if (recommend.id) {
    // 更新
    const updates = [];
    const params = [];
    
    const fields = ['title', 'subtitle', 'image', 'content', 'link', 'source', 'officialUrl', 'onlineTime', 'offlineTime', 'status', 'sort'];
    for (const field of fields) {
      if (recommend[field] !== undefined) {
        updates.push(`${field} = ?`);
        if (field === 'status') {
          params.push(recommend[field] ? 1 : 0);
        } else {
          params.push(recommend[field]);
        }
      }
    }
    
    if (updates.length > 0) {
      params.push(recommend.id);
      run(`UPDATE daily_recommend SET ${updates.join(', ')} WHERE id = ?`, params);
    }
  } else {
    // 新增
    run(`
      INSERT INTO daily_recommend (title, subtitle, image, content, link, source, officialUrl, onlineTime, offlineTime, status, sort)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `, [
      recommend.title || '',
      recommend.subtitle || '',
      recommend.image || '',
      recommend.content || '',
      recommend.link || '',
      recommend.source || 'custom',
      recommend.officialUrl || '',
      recommend.onlineTime || new Date().toISOString(),
      recommend.offlineTime || null,
      recommend.sort || 0
    ]);
  }
  
  res.json({ code: 200, message: '保存成功' });
});

// 删除每日推荐
router.post('/recommends/delete/:id', adminAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  run('DELETE FROM daily_recommend WHERE id = ?', [id]);
  res.json({ code: 200, message: '删除成功' });
});

// 获取古籍分类列表
router.get('/bookCategories', adminAuth, async (req, res) => {
  const categories = query('SELECT * FROM book_categories ORDER BY sort ASC, id ASC');
  
  const result = categories.map(c => ({
    ...c,
    status: !!c.status
  }));
  
  res.json({ code: 200, data: result });
});

// 保存古籍分类
router.post('/bookCategories/save', adminAuth, async (req, res) => {
  const category = req.body;
  
  if (category.id) {
    // 更新
    const updates = [];
    const params = [];
    
    const fields = ['name', 'sort', 'status'];
    for (const field of fields) {
      if (category[field] !== undefined) {
        updates.push(`${field} = ?`);
        if (field === 'status') {
          params.push(category[field] ? 1 : 0);
        } else {
          params.push(category[field]);
        }
      }
    }
    
    if (updates.length > 0) {
      params.push(category.id);
      run(`UPDATE book_categories SET ${updates.join(', ')} WHERE id = ?`, params);
    }
  } else {
    // 新增
    run(`
      INSERT INTO book_categories (name, sort, status, createTime)
      VALUES (?, ?, 1, ?)
    `, [
      category.name || '',
      category.sort || 0,
      new Date().toISOString()
    ]);
  }
  
  res.json({ code: 200, message: '保存成功' });
});

// 删除古籍分类
router.post('/bookCategories/delete/:id', adminAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  run('DELETE FROM book_categories WHERE id = ?', [id]);
  res.json({ code: 200, message: '删除成功' });
});

// 获取经书列表
router.get('/books', adminAuth, async (req, res) => {
  const { categoryId } = req.query;
  let sql = 'SELECT * FROM books';
  let params = [];
  
  if (categoryId) {
    sql += ' WHERE categoryId = ?';
    params.push(parseInt(categoryId));
  }
  
  sql += ' ORDER BY id ASC';
  
  const books = query(sql, params);
  
  // 转换布尔值
  const result = books.map(b => ({
    ...b,
    status: !!b.status
  }));
  
  res.json({ code: 200, data: result });
});

// 保存经书
router.post('/books/save', adminAuth, async (req, res) => {
  const book = req.body;
  
  if (book.id) {
    // 更新
    const updates = [];
    const params = [];
    
    const fields = ['title', 'cover', 'author', 'pdfUrl', 'description', 'content', 'categoryId', 'fileType', 'fileUrl', 'status'];
    for (const field of fields) {
      if (book[field] !== undefined) {
        updates.push(`${field} = ?`);
        if (field === 'status') {
          params.push(book[field] ? 1 : 0);
        } else {
          params.push(book[field]);
        }
      }
    }
    
    if (updates.length > 0) {
      params.push(book.id);
      run(`UPDATE books SET ${updates.join(', ')} WHERE id = ?`, params);
    }
  } else {
    // 新增
    run(`
      INSERT INTO books (title, cover, author, pdfUrl, description, content, categoryId, fileType, fileUrl, status, createTime)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `, [
      book.title || '',
      book.cover || '',
      book.author || '',
      book.pdfUrl || '',
      book.description || '',
      book.content || '',
      book.categoryId || null,
      book.fileType || '',
      book.fileUrl || '',
      new Date().toISOString()
    ]);
  }
  
  res.json({ code: 200, message: '保存成功' });
});

// 删除经书
router.post('/books/delete/:id', adminAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  run('DELETE FROM books WHERE id = ?', [id]);
  res.json({ code: 200, message: '删除成功' });
});

// 获取音乐列表
router.get('/musics', adminAuth, async (req, res) => {
  const musics = query('SELECT * FROM musics ORDER BY id ASC');
  
  // 转换布尔值
  const result = musics.map(m => ({
    ...m,
    status: !!m.status
  }));
  
  res.json({ code: 200, data: result });
});

// 保存音乐
router.post('/musics/save', adminAuth, async (req, res) => {
  const music = req.body;
  
  if (music.id) {
    // 更新
    const updates = [];
    const params = [];
    
    const fields = ['title', 'cover', 'url', 'artist', 'duration', 'status'];
    for (const field of fields) {
      if (music[field] !== undefined) {
        updates.push(`${field} = ?`);
        if (field === 'status') {
          params.push(music[field] ? 1 : 0);
        } else {
          params.push(music[field]);
        }
      }
    }
    
    if (updates.length > 0) {
      params.push(music.id);
      run(`UPDATE musics SET ${updates.join(', ')} WHERE id = ?`, params);
    }
  } else {
    // 新增
    run(`
      INSERT INTO musics (title, cover, url, artist, duration, status, createTime)
      VALUES (?, ?, ?, ?, ?, 1, ?)
    `, [
      music.title || '',
      music.cover || '',
      music.url || '',
      music.artist || '',
      music.duration || '',
      new Date().toISOString()
    ]);
  }
  
  res.json({ code: 200, message: '保存成功' });
});

// 删除音乐
router.post('/musics/delete/:id', adminAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  run('DELETE FROM musics WHERE id = ?', [id]);
  res.json({ code: 200, message: '删除成功' });
});

// 获取福卡配置（普通福卡 / 活动福卡两套图池，开关决定生效哪套）；effectivePool 为服务端当前实际用于掉落的图池
router.get('/fuka-config', adminAuth, async (req, res) => {
  const data = chanlinConfigService.normalizeFukaConfig(getConfig('fukaConfig'));
  const effective = chanlinConfigService.fukaPool();
  res.json({ code: 200, data: { ...data, effectiveMode: effective.mode, effectivePool: effective.pool } });
});

// 保存福卡配置
router.post('/fuka-config', adminAuth, async (req, res) => {
  setConfig('fukaConfig', chanlinConfigService.normalizeFukaConfig(req.body));
  res.json({ code: 200, message: '保存成功' });
});

// 获取系统配置（会员等级 1~4 个，每个含名称 / 价格 / 周期；未配置时给出默认等级）
router.get('/system-config', adminAuth, async (req, res) => {
  const cfg = getConfig('systemConfig') || {};
  const levels = membershipService.memberLevels();
  res.json({ code: 200, data: { ...cfg, memberLevels: levels, vipName: levels[0].name, vipPeriod: levels[0].period } });
});

// 保存系统配置
router.post('/system-config', adminAuth, async (req, res) => {
  const body = req.body || {};
  // 会员等级：1~4 个，名称不能为空且不能重复，价格需大于 0，周期需合法
  const levels = membershipService.memberLevels().map(l => ({ ...l }));
  const rawLevels = Array.isArray(body.memberLevels) ? body.memberLevels : levels;
  if (!rawLevels.length) return res.status(400).json({ code: 400, message: '请至少配置一个会员等级' });
  if (rawLevels.length > membershipService.MAX_LEVELS) return res.status(400).json({ code: 400, message: `会员等级最多 ${membershipService.MAX_LEVELS} 个` });
  const names = new Set();
  const normalized = [];
  for (let i = 0; i < rawLevels.length; i++) {
    const raw = rawLevels[i] || {};
    const name = String(raw.name || '').trim();
    if (!name) return res.status(400).json({ code: 400, message: `请填写第 ${i + 1} 个会员等级的名称` });
    if (names.has(name)) return res.status(400).json({ code: 400, message: `会员等级名称「${name}」重复` });
    names.add(name);
    const price = parseFloat(raw.price);
    if (!isFinite(price) || price <= 0) return res.status(400).json({ code: 400, message: `请填写「${name}」的正确价格` });
    normalized.push(membershipService.normalizeLevel({ ...raw, id: raw.id || `lv${Date.now().toString(36)}${i}` }, i));
  }
  body.memberLevels = normalized;
  // 兼容旧版小程序：第一个等级同步写入单等级字段
  body.vipName = normalized[0].name;
  body.vipPeriod = normalized[0].period;
  body.memberPrice = normalized[0].price;
  setConfig('systemConfig', body);
  res.json({ code: 200, message: '保存成功' });
});

// ========== 匿名墙（用户在禅林各尊佛像前提交的祈福 / 心愿内容） ==========

// 匿名墙列表：展示祈福内容、对应佛像、随喜次数，按提交时间倒序
router.get('/anonymous-wall', adminAuth, async (req, res) => {
  const list = query(`
    SELECT p.id, p.userId, p.buddhaId, p.buddhaName, p.category, p.content, p.createTime,
           u.nickname,
           (SELECT COUNT(*) FROM prayer_likes l WHERE l.prayerId = p.id) AS likes
    FROM user_prayers p
    LEFT JOIN users u ON u.id = p.userId
    ORDER BY p.createTime DESC
  `);
  res.json({ code: 200, data: list.map(item => ({
    id: item.id,
    userId: item.userId,
    nickname: item.nickname || (item.userId ? '已注销用户' : '匿名用户'),
    buddhaName: item.buddhaName || '',
    category: item.category || '',
    content: item.content || '',
    likes: item.likes || 0,
    createTime: item.createTime
  })) });
});

// 匿名墙删除（支持单个或批量，body: { ids: [1, 2, 3] }）；同时清除对应的随喜记录
router.post('/anonymous-wall/delete', adminAuth, async (req, res) => {
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.map(Number).filter(n => n > 0) : [];
  if (!ids.length) return res.status(400).json({ code: 400, message: '请选择要删除的内容' });
  const placeholders = ids.map(() => '?').join(', ');
  run(`DELETE FROM prayer_likes WHERE prayerId IN (${placeholders})`, ids);
  const result = run(`DELETE FROM user_prayers WHERE id IN (${placeholders})`, ids);
  res.json({ code: 200, message: `已删除 ${result.changes || ids.length} 条内容` });
});

// ========== 菩提树管理 ==========

// 获取菩提树配置
router.get('/bodhi-config', adminAuth, (req, res) => {
  const config = getConfig('bodhiConfig') || {
    stages: [100, 300, 600, 1000, 1500],
    waterPerTime: 20,
    dailyWaterLimit: 33,
    rewards: []
  };
  res.json({ code: 200, data: config });
});

// 保存菩提树配置
router.post('/bodhi-config', adminAuth, (req, res) => {
  const { stages, waterPerTime, dailyWaterLimit, validDays, rewards } = req.body;
  if (!Array.isArray(stages) || stages.length !== 5) {
    return res.json({ code: 400, message: '阶段配置不正确' });
  }
  // 验证阶段阈值递增
  for (let i = 1; i < stages.length; i++) {
    if (stages[i] <= stages[i - 1]) {
      return res.json({ code: 400, message: `阶段${i + 1}阈值必须大于阶段${i}阈值` });
    }
  }
  const days = Number(validDays) > 0 ? Math.floor(Number(validDays)) : 0;
  setConfig('bodhiConfig', { stages, waterPerTime, dailyWaterLimit, validDays: days, rewards: rewards || [] });
  res.json({ code: 200, message: '保存成功' });
});

// 获取所有菩提树地址记录
router.get('/bodhi-addresses', adminAuth, (req, res) => {
  const records = query(`
    SELECT br.*, u.nickname, u.avatar
    FROM bodhi_records br
    LEFT JOIN users u ON br.userId = u.id
    ORDER BY br.createTime DESC
  `);
  const result = records.map(r => ({
    ...r,
    createTime: r.createTime ? new Date(r.createTime).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : ''
  }));
  res.json({ code: 200, data: result });
});

// 填写快递单号
router.post('/bodhi-express', adminAuth, (req, res) => {
  const { id, expressCompany, expressNo } = req.body;
  if (!id || !expressCompany || !expressNo) {
    return res.json({ code: 400, message: '请填写完整快递信息' });
  }
  const record = get('SELECT * FROM bodhi_records WHERE id = ?', [id]);
  if (!record) {
    return res.json({ code: 400, message: '记录不存在' });
  }
  const newStatus = record.status === 'growing' ? 'success' : 'shipped';
  run('UPDATE bodhi_records SET status = ?, expressCompany = ?, expressNo = ?, updateTime = ? WHERE id = ?',
    [newStatus, expressCompany, expressNo, new Date().toISOString(), id]);
  res.json({ code: 200, message: '保存成功' });
});

// ========== 莲池管理 ==========

// 获取莲池配置
router.get('/lotus-config', adminAuth, (req, res) => {
  const config = getConfig('lotusConfig') || {
    stages: [100, 300, 600, 1000, 1500],
    dewPerTime: 5,
    dailyWaterLimit: 30
  };
  res.json({ code: 200, data: config });
});

// 保存莲池配置
router.post('/lotus-config', adminAuth, (req, res) => {
  const { stages, dewPerTime, dailyWaterLimit, validDays } = req.body;
  if (!Array.isArray(stages) || stages.length !== 5) {
    return res.json({ code: 400, message: '阶段配置不正确' });
  }
  for (let i = 1; i < stages.length; i++) {
    if (stages[i] <= stages[i - 1]) {
      return res.json({ code: 400, message: `阶段${i + 1}阈值必须大于阶段${i}阈值` });
    }
  }
  const days = Number(validDays) > 0 ? Math.floor(Number(validDays)) : 0;
  setConfig('lotusConfig', { stages, dewPerTime, dailyWaterLimit, validDays: days });
  res.json({ code: 200, message: '保存成功' });
});

// ========== 放生管理 ==========

// 获取放生配置
router.get('/release-config', adminAuth, (req, res) => {
  const config = getConfig('releaseConfig') || { dailyLimit: 9, animals: [] };
  res.json({ code: 200, data: config });
});

// 保存放生配置
router.post('/release-config', adminAuth, (req, res) => {
  const { dailyLimit, animals } = req.body;
  if (!dailyLimit || dailyLimit < 1) {
    return res.json({ code: 400, message: '每日上限不正确' });
  }
  setConfig('releaseConfig', { dailyLimit, animals: animals || [] });
  res.json({ code: 200, message: '保存成功' });
});

// ===== 娱乐（云堂 · 双人共敲）=====
const muyuSkinService = require('../services/muyuSkin');

// 云堂页配置：背景图 / 邀请按钮文案 / 主标题 / 副标题
router.get('/duo-config', adminAuth, (req, res) => {
  res.json({ code: 200, data: muyuSkinService.normalizeDuoConfig(getConfig('duoConfig')) });
});

router.post('/duo-config', adminAuth, (req, res) => {
  const body = req.body || {};
  if (typeof body.title === 'string' && !body.title.trim()) {
    return res.json({ code: 400, message: '主标题不能为空' });
  }
  if (typeof body.inviteText === 'string' && !body.inviteText.trim()) {
    return res.json({ code: 400, message: '邀请按钮文案不能为空' });
  }
  const config = muyuSkinService.normalizeDuoConfig(body);
  setConfig('duoConfig', config);
  res.json({ code: 200, message: '保存成功', data: config });
});

// 木鱼皮肤：默认皮肤免费，其余用宝石兑换（兑换后永久有效）
router.get('/muyu-skins', adminAuth, (req, res) => {
  res.json({ code: 200, data: { skins: muyuSkinService.getSkins() } });
});

router.post('/muyu-skins', adminAuth, (req, res) => {
  const list = Array.isArray(req.body && req.body.skins) ? req.body.skins : [];
  const skins = muyuSkinService.normalizeSkins(list);
  if (!skins.length) {
    return res.json({ code: 400, message: '至少保留一个皮肤（默认皮肤）' });
  }
  setConfig('muyuSkins', skins);
  res.json({ code: 200, message: '保存成功', data: { skins } });
});

// ========== 宝石任务配置 ==========

// 获取宝石任务配置：每个任务的标题、副标题、宝石（每日次数上限固定，只读展示）
router.get('/fortune-task-config', adminAuth, (req, res) => {
  const defs = fortuneTask.getDefs();
  const list = Object.keys(defs).map((key) => ({
    key,
    title: defs[key].title,
    sub: defs[key].sub,
    reward: defs[key].reward,
    limit: defs[key].limit
  }));
  res.json({ code: 200, data: { tasks: list } });
});

// 保存宝石任务配置
router.post('/fortune-task-config', adminAuth, (req, res) => {
  const body = req.body || {};
  // 兼容数组形式（每项含 key）与对象形式（key → 配置）
  const input = Array.isArray(body.tasks)
    ? body.tasks.reduce((acc, item) => { if (item && item.key) acc[item.key] = item; return acc; }, {})
    : body.tasks;
  const saved = fortuneTask.saveConfig({ tasks: input });
  if (saved.error) {
    return res.json({ code: 400, message: saved.error });
  }
  res.json({ code: 200, message: '保存成功' });
});

// ========== 安寝音效配置 ==========

// 读取安寝音效配置：标签名称与每个标签下的音效
router.get('/meditation-sounds', adminAuth, (req, res) => {
  res.json({ code: 200, data: { groups: meditationSounds.getGroups() } });
});

// 保存安寝音效配置
router.post('/meditation-sounds', adminAuth, (req, res) => {
  const saved = meditationSounds.save(req.body);
  if (saved.error) {
    return res.json({ code: 400, message: saved.error });
  }
  res.json({ code: 200, message: '保存成功' });
});

// 安寝音效只允许上传音频文件，单个最大 50MB
const soundUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (cosStorage.audioExt(file.originalname)) return cb(null, true);
    cb(new Error('只支持 MP3、M4A、WAV、OGG、AAC、FLAC 格式的音频'));
  }
});

// 上传安寝音效的音频文件到存储桶，返回音频地址；保存配置时填入对应音效
router.post('/meditation-sounds/upload', adminAuth, (req, res, next) => {
  // 上传出错（格式不对、超过大小）时返回具体原因，不按服务器内部错误处理
  soundUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE' ? '音频文件不能超过 50MB' : (err.message || '上传失败');
    res.status(400).json({ code: 400, message });
  });
}, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ code: 400, message: '请选择要上传的音频文件' });
  }
  try {
    // 上传组件传来的中文文件名会按另一种编码到达，这里转回中文
    const filename = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const result = await cosStorage.uploadAudio({ buffer: req.file.buffer, filename: req.file.originalname });
    res.json({
      code: 200,
      message: '上传成功',
      data: { url: result.url, filename }
    });
  } catch (error) {
    res.status(500).json({ code: 500, message: error.message || '上传失败' });
  }
});

module.exports = router;
