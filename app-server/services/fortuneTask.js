// 宝石任务：按北京时间自然日限次发放宝石，每发放一次写一条记录
// 今日完成次数、累计任务宝石都以本表的记录为准
const { get, query, run, getConfig } = require('../config/db');
const fortuneLedger = require('./fortuneLedger');

// 每个任务的默认标题、副标题、每次奖励与每日次数上限
// 标题、副标题、奖励可在管理后台「任务配置」中修改（保存在 config 表的 fortuneTaskConfig）；每日次数上限固定在这里
// 副标题里的 {reward} 会替换为当前配置的宝石
const TASKS = {
  signin: { title: '每日签到', sub: '每日签到 · +{reward}宝石', reward: 10, limit: 1 },
  worship: { title: '禅林礼佛', sub: '每日一次 · +{reward}宝石', reward: 5, limit: 1 },
  siyu: { title: '记录私语', sub: '每日一次 · +{reward}宝石', reward: 5, limit: 1 },
  sleep: { title: '静心安寝', sub: '每日一次 · +{reward}宝石', reward: 5, limit: 1 },
  calendar: { title: '查阅佛历', sub: '每日一次 · +{reward}宝石', reward: 5, limit: 1 },
  // 创建时光册成功后由服务端发放（见 routes/monument.js），每日一次
  monument: { title: '添加时光册', sub: '每日一次 · +{reward}宝石', reward: 5, limit: 1 },
  release: { title: '释归云放生', sub: '每日九次 · 每次+{reward}宝石', reward: 1, limit: 9 },
  invite: { title: '邀好友得宝石', sub: '邀请新用户 +{reward}宝石，每日5次', reward: 10, limit: 5 },
  // 进入福德页即完成（小程序进入页面时上报）
  fude: { title: '福德轻敲', sub: '每日一次 · +{reward}宝石', reward: 5, limit: 1 },
  // 会员每日自动发放：每天 0 点由服务端自动发放（见 services/fortuneLedger.js），非会员不可见
  vipDaily: { title: '会员每日宝石', sub: '每日0点自动发放 · +{reward}宝石', reward: 200, limit: 1, vipOnly: true }
};

// 后台配置的键名
const CONFIG_KEY = 'fortuneTaskConfig';
const SUB_MAX = 40;
const TITLE_MAX = 20;
const REWARD_MAX = 999;


// 读取后台配置并与默认值合并：key → { title, sub, reward, limit }
function getDefs() {
  const saved = getConfig(CONFIG_KEY) || {};
  const tasks = saved.tasks && typeof saved.tasks === 'object' ? saved.tasks : {};
  const defs = {};
  Object.keys(TASKS).forEach((key) => {
    const d = TASKS[key];
    const c = tasks[key] || {};
    defs[key] = {
      title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : d.title,
      sub: typeof c.sub === 'string' && c.sub.trim() ? c.sub.trim() : d.sub,
      reward: Number.isFinite(Number(c.reward)) && Number(c.reward) >= 0 ? Math.floor(Number(c.reward)) : d.reward,
      limit: d.limit,
      vipOnly: !!d.vipOnly
    };
  });
  return defs;
}

// 校验并整理后台提交的配置，返回 { tasks } 或 { error }
function normalizeConfig(body) {
  const input = body && body.tasks && typeof body.tasks === 'object' ? body.tasks : {};
  const tasks = {};
  const keys = Object.keys(TASKS);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const c = input[key] || {};
    const title = typeof c.title === 'string' ? c.title.trim() : '';
    const sub = typeof c.sub === 'string' ? c.sub.trim() : '';
    const reward = Number(c.reward);
    if (!title) return { error: '「' + TASKS[key].title + '」的标题不能为空' };
    if (title.length > TITLE_MAX) return { error: '「' + TASKS[key].title + '」的标题不超过' + TITLE_MAX + '字' };
    if (!sub) return { error: '「' + TASKS[key].title + '」的副标题不能为空' };
    if (sub.length > SUB_MAX) return { error: '「' + TASKS[key].title + '」的副标题不超过' + SUB_MAX + '字' };
    if (!Number.isFinite(reward) || reward < 0 || Math.floor(reward) !== reward) return { error: '「' + TASKS[key].title + '」的宝石需为不小于 0 的整数' };
    if (reward > REWARD_MAX) return { error: '「' + TASKS[key].title + '」的宝石不能超过' + REWARD_MAX };
    tasks[key] = { title, sub, reward };
  }
  return { tasks };
}

// 后台保存配置后调用：合并到默认值后存回 config 表
function saveConfig(body) {
  const normalized = normalizeConfig(body);
  if (normalized.error) return normalized;
  run('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)', [CONFIG_KEY, JSON.stringify({ tasks: normalized.tasks })]);
  return { tasks: normalized.tasks };
}

// 副标题中的 {reward} 替换为当前奖励
function renderSub(def) {
  return String(def.sub).replace(/\{reward\}/g, String(def.reward));
}

// 只能由小程序主动上报的任务：查阅佛历、进入福德页；其余任务由服务端在对应业务成功后自动发放
const CLIENT_REPORT_KEYS = ['calendar', 'fude'];

// 北京时间当天的日期 YYYY-MM-DD
function todayStr() {
  const now = new Date();
  const cn = new Date(now.getTime() + (now.getTimezoneOffset() + 480) * 60000);
  const p = (n) => String(n).padStart(2, '0');
  return `${cn.getFullYear()}-${p(cn.getMonth() + 1)}-${p(cn.getDate())}`;
}

// 累计发放的任务宝石
function earnedTotal(userId) {
  const row = get('SELECT COALESCE(SUM(reward), 0) AS total FROM fortune_task_records WHERE userId = ?', [userId]);
  return row ? (row.total || 0) : 0;
}

// 今日各任务的发放次数
function todayCounts(userId) {
  const rows = query('SELECT taskKey, COUNT(*) AS count FROM fortune_task_records WHERE userId = ? AND date = ? GROUP BY taskKey', [userId, todayStr()]);
  const counts = {};
  rows.forEach((r) => { counts[r.taskKey] = r.count || 0; });
  return counts;
}

// 生成接口返回用的宝石字段（fortuneBalance 为现有宝石，以收支明细为准）
function resultOf(userId, granted, def, count) {
  return {
    fortuneReward: granted ? def.reward : 0,
    fortuneEarned: earnedTotal(userId),
    fortuneBalance: fortuneLedger.balance(userId),
    fortuneCount: count,
    fortuneLimit: def.limit
  };
}

// 发放一次任务宝石：今日次数未用完才发放，用完则不再发放；每次奖励以当前后台配置为准
// 返回 { fortuneReward 本次奖励, fortuneEarned 累计任务宝石, fortuneCount 今日已发放次数, fortuneLimit 今日上限 }
function grant(userId, taskKey) {
  const defs = getDefs();
  const def = defs[taskKey];
  if (!def || !userId) {
    return { fortuneReward: 0, fortuneEarned: 0, fortuneCount: 0, fortuneLimit: 0 };
  }
  const count = todayCounts(userId)[taskKey] || 0;
  if (count >= def.limit) {
    return resultOf(userId, false, def, count);
  }
  // 奖励为 0 的任务不写发放记录
  if (def.reward > 0) {
    const now = new Date().toISOString();
    const saved = run('INSERT INTO fortune_task_records (userId, date, taskKey, reward, createTime) VALUES (?, ?, ?, ?, ?)',
      [userId, todayStr(), taskKey, def.reward, now]);
    // 收支明细：记一条收入
    fortuneLedger.record(userId, 'income', def.title, def.reward, 'task', saved.lastInsertRowid, now);
  }
  return resultOf(userId, def.reward > 0, def, count + 1);
}

// 今日全部任务的状态（标题、副标题、奖励按后台配置返回）
// isVip：非会员不返回「会员每日宝石」任务；会员的该项每天由服务端自动发放，状态固定为已完成
function status(userId, isVip) {
  const defs = getDefs();
  const counts = todayCounts(userId);
  const tasks = {};
  Object.keys(defs).forEach((key) => {
    const def = defs[key];
    if (def.vipOnly && !isVip) return;
    const count = def.vipOnly ? 1 : (counts[key] || 0);
    tasks[key] = {
      title: def.title,
      sub: renderSub(def),
      reward: def.reward,
      count,
      limit: def.limit,
      done: def.vipOnly ? true : count >= def.limit,
      left: def.vipOnly ? 0 : Math.max(0, def.limit - count)
    };
  });
  return { date: todayStr(), tasks, earned: earnedTotal(userId), balance: fortuneLedger.balance(userId) };
}

module.exports = { TASKS, CLIENT_REPORT_KEYS, todayStr, grant, status, earnedTotal, getDefs, saveConfig };
