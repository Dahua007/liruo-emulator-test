// 宝石收支明细：任务发放、会员每日宝石记为收入，兑换照片修复额度记为支出
// 宝石余额以本表为准：余额 = 收入合计 - 支出合计；敲木鱼不计入宝石
// 明细写入时记录当时的名称与数值，之后修改任务配置不影响已有明细
const { get, query, run, getConfig } = require('../config/db');

// 兑换 1 次照片修复额度的明细名称与消耗的宝石（老照片修复的兑换接口使用同一数值）
const RESTORE_EXCHANGE = { name: '兑换照片修复额度', cost: 50 };
// 会员每日宝石：北京时间每天 0 点给会员发放的宝石
const VIP_DAILY = { name: '会员每日宝石', amount: 200 };

const PAGE_SIZE_DEFAULT = 20;
const PAGE_SIZE_MAX = 50;
const pad2 = (n) => String(n).padStart(2, '0');

// 北京时间当天的日期 YYYY-MM-DD
function todayStr(now) {
  const d = now || new Date();
  const cn = new Date(d.getTime() + (d.getTimezoneOffset() + 480) * 60000);
  return cn.getFullYear() + '-' + pad2(cn.getMonth() + 1) + '-' + pad2(cn.getDate());
}

// 时间转为北京时间 YYYY-MM-DD HH:mm
function formatTime(value) {
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  const cn = new Date(d.getTime() + (d.getTimezoneOffset() + 480) * 60000);
  return cn.getFullYear() + '-' + pad2(cn.getMonth() + 1) + '-' + pad2(cn.getDate()) + ' ' + pad2(cn.getHours()) + ':' + pad2(cn.getMinutes());
}

// 写入一条明细；同一来源记录（userId + refType + refId）只保留一条
// 不带来源的明细（refType 为空）每次都写入
function record(userId, type, name, amount, refType, refId, createTime) {
  const n = Math.floor(Number(amount));
  if (!userId || (type !== 'income' && type !== 'expense') || !(n > 0)) return false;
  // 支出防线：现有余额不足以覆盖这笔支出时拒绝写入，避免任何调用方漏查余额把宝石扣成负数
  if (type === 'expense' && balance(userId) < n) return false;
  const saved = run('INSERT OR IGNORE INTO fortune_records (userId, type, name, amount, refType, refId, createTime) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [userId, type, String(name || ''), n, refType || null, refId || null, createTime || new Date().toISOString()]);
  return !!(saved && saved.changes > 0);
}

// 已补录过的用户（服务运行期间每个用户只补录一次）
const backfilledUsers = new Set();

// 把明细功能上线前已有的任务发放、修复额度兑换记录补成明细；已补过的不会重复
function backfill(userId) {
  if (!userId || backfilledUsers.has(userId)) return;
  backfilledUsers.add(userId);
  // 补录时任务名称取当前后台配置的标题
  const defs = require('./fortuneTask').getDefs();
  Object.keys(defs).forEach((key) => {
    run(`INSERT OR IGNORE INTO fortune_records (userId, type, name, amount, refType, refId, createTime)
      SELECT f.userId, 'income', ?, f.reward, 'task', f.id, f.createTime
      FROM fortune_task_records f
      WHERE f.userId = ? AND f.taskKey = ? AND f.reward > 0`, [defs[key].title, userId, key]);
  });
  run(`INSERT OR IGNORE INTO fortune_records (userId, type, name, amount, refType, refId, createTime)
    SELECT e.userId, 'expense', ?, ?, 'exchange', e.id, e.createTime
    FROM restore_exchanges e
    WHERE e.userId = ?`, [RESTORE_EXCHANGE.name, RESTORE_EXCHANGE.cost, userId]);
}

// 累计获得（收入合计）与累计支出
function totals(userId) {
  const rows = query('SELECT type, COALESCE(SUM(amount), 0) AS total FROM fortune_records WHERE userId = ? GROUP BY type', [userId]);
  let earned = 0;
  let spent = 0;
  rows.forEach((r) => {
    if (r.type === 'income') earned = r.total || 0;
    else if (r.type === 'expense') spent = r.total || 0;
  });
  return { earned, spent };
}

// 现有宝石 = 累计获得 - 累计支出
function balance(userId) {
  if (!userId) return 0;
  backfill(userId);
  const sum = totals(userId);
  return sum.earned - sum.spent;
}

// 会员每日宝石：北京时间每天发放一次；用户当前不是会员时不发放
// 返回本次是否发放
function grantVipDaily(userId, isVip, now) {
  if (!userId) return false;
  const d = now || new Date();
  let vip = !!isVip;
  if (vip) {
    // 以数据库中的会员状态与有效期为准
    const user = get('SELECT isVip, vipExpireTime FROM users WHERE id = ?', [userId]);
    vip = !!(user && user.isVip && (!user.vipExpireTime || new Date(user.vipExpireTime) > d));
  }
  if (!vip) return false;
  // 来源用「日期」标识，同一天只发放一次；名称与宝石取后台「任务配置」里的「会员每日宝石」
  let setting = null;
  try {
    const cfg = getConfig('fortuneTaskConfig');
    const c = cfg && cfg.tasks && cfg.tasks.vipDaily;
    if (c && typeof c.title === 'string' && c.title.trim() && Number.isFinite(Number(c.reward)) && Number(c.reward) >= 0) {
      setting = { name: c.title.trim(), amount: Math.floor(Number(c.reward)) };
    }
  } catch (e) {
    // 配置异常时用默认值
  }
  const name = setting ? setting.name : VIP_DAILY.name;
  const amount = setting ? setting.amount : VIP_DAILY.amount;
  return record(userId, 'income', name, amount, 'vipDaily', Number(todayStr(d).replace(/-/g, '')), d.toISOString());
}

// 给当前所有会员发放当日会员宝石，返回发放人数
function grantVipDailyAll(now) {
  const d = now || new Date();
  const users = query('SELECT id FROM users WHERE isVip = 1 AND (vipExpireTime IS NULL OR vipExpireTime > ?)', [d.toISOString()]);
  let count = 0;
  users.forEach((u) => { if (grantVipDaily(u.id, true, d)) count++; });
  return count;
}

// 每天北京时间 0 点给会员发放当日宝石；重复执行不会重复发放
let schedulerTimer = null;
let schedulerLastDate = '';
function startVipDailyScheduler() {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    try {
      const now = new Date();
      const date = todayStr(now);
      // 0 点到 0 点 1 分之间执行一次
      const minutes = (now.getTime() + (now.getTimezoneOffset() + 480) * 60000) % 86400000 / 60000;
      if (minutes > 1 || schedulerLastDate === date) return;
      schedulerLastDate = date;
      const count = grantVipDailyAll(now);
      if (count > 0) console.log('已发放会员每日宝石:', date, '共', count, '人');
    } catch (e) {
      console.error('发放会员每日宝石失败:', e);
    }
  }, 20 * 1000);
}

// 某一类明细（时间由近到远，分页）
// 返回 { type, list: [{ id, name, amount, time }], page, pageSize, hasMore, earned, spent, balance }
function list(userId, type, page, pageSize) {
  if (!userId || (type !== 'income' && type !== 'expense')) {
    return { type: type || '', list: [], page: 1, pageSize: PAGE_SIZE_DEFAULT, hasMore: false, earned: 0, spent: 0, balance: 0 };
  }
  backfill(userId);
  const size = Math.min(PAGE_SIZE_MAX, Math.max(1, Math.floor(Number(pageSize)) || PAGE_SIZE_DEFAULT));
  const p = Math.max(1, Math.floor(Number(page)) || 1);
  const rows = query('SELECT id, name, amount, createTime FROM fortune_records WHERE userId = ? AND type = ? ORDER BY createTime DESC, id DESC LIMIT ? OFFSET ?',
    [userId, type, size, (p - 1) * size]);
  const sum = totals(userId);
  return {
    type,
    list: rows.map((r) => ({ id: r.id, name: r.name || '', amount: Number(r.amount) || 0, time: formatTime(r.createTime) })),
    page: p,
    pageSize: size,
    hasMore: rows.length >= size,
    earned: sum.earned,
    spent: sum.spent,
    balance: sum.earned - sum.spent
  };
}

module.exports = { RESTORE_EXCHANGE, VIP_DAILY, todayStr, record, backfill, totals, balance, grantVipDaily, grantVipDailyAll, startVipDailyScheduler, list };
