// 签到排行榜：每天北京时间 0 点按「连续签到天数」生成一次快照，小程序端一天只拉一次
const { query, run, get } = require('../config/db');

const LIMIT = 20;

// 北京日期 YYYY-MM-DD；offsetDays 为负数表示往前几天
function bjDate(offsetDays) {
  const now = new Date();
  const d = new Date(now.getTime() + (now.getTimezoneOffset() + 480) * 60000 + (offsetDays || 0) * 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

// 生成某一天的快照；返回上榜人数
// 上榜条件：快照日仍未断签（最近一次签到为快照日前一天或当天）；断签的用户连续天数已重置，不上榜
// 排名：连续签到天数降序；同天数按最近签到日期靠前者在前；再按注册先后，保证名次稳定
function build(date) {
  const day = date || bjDate(0);
  const yesterday = bjDate(-1);
  const rows = query(`
    SELECT id, nickname, avatar, continuousSignDays, lastSignDate
    FROM users
    WHERE continuousSignDays > 0 AND (lastSignDate = ? OR lastSignDate = ?)
    ORDER BY continuousSignDays DESC, lastSignDate DESC, id ASC
    LIMIT ?
  `, [yesterday, day, LIMIT]);
  run('DELETE FROM sign_ranking WHERE date = ?', [day]);
  const now = new Date().toISOString();
  rows.forEach((u, index) => {
    run(`
      INSERT INTO sign_ranking (date, rank, userId, nickname, avatar, days, createTime)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [day, index + 1, u.id, u.nickname, u.avatar, u.continuousSignDays, now]);
  });
  return rows.length;
}

// 今天（北京时间）的快照不存在时生成；服务重启、错过 0 点都会在下次检查时补生成
function ensureToday() {
  const day = bjDate(0);
  const row = get('SELECT id FROM sign_ranking WHERE date = ? LIMIT 1', [day]);
  if (row) return false;
  const count = build(day);
  console.log('已生成签到排行榜:', day, '共', count, '人');
  return true;
}

// 读取今天（北京时间）的快照；快照还没生成时先按当前数据即时生成一次
function list() {
  const day = bjDate(0);
  let rows = query('SELECT rank, nickname, avatar, days FROM sign_ranking WHERE date = ? ORDER BY rank ASC', [day]);
  if (!rows.length) {
    build(day);
    rows = query('SELECT rank, nickname, avatar, days FROM sign_ranking WHERE date = ? ORDER BY rank ASC', [day]);
  }
  return { date: day, list: rows.map((r) => ({ rank: r.rank, nickname: r.nickname, avatar: r.avatar, signDays: r.days })) };
}

// 每分钟检查一次：过了北京时间 0 点自动生成新一天的快照
let timer = null;
function startScheduler() {
  if (timer) return;
  ensureToday();
  timer = setInterval(() => {
    try { ensureToday(); } catch (e) { console.error('生成签到排行榜失败:', e); }
  }, 60 * 1000);
}

module.exports = { LIMIT, bjDate, build, ensureToday, list, startScheduler };
