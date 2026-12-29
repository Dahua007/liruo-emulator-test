/**
 * 北京时间(UTC+8)工具
 *
 * 背景：前端提交的 remindTime 是北京墙上时间字符串 "YYYY-MM-DDTHH:mm:ss"（不带时区），
 * 数据库按文本存储。若直接与 new Date().toISOString()（UTC，带 .000Z）做字符串比较，
 * 会产生 8 小时偏差，导致提醒延迟 8 小时发送、过期待办无法及时进入历史。
 *
 * 统一约定：数据库中所有 remindTime 均为北京墙上时间字符串 "YYYY-MM-DDTHH:mm:ss"。
 */

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

function pad(n) {
  return String(n).padStart(2, '0');
}

/**
 * 将 Date 格式化为北京时间字符串 YYYY-MM-DDTHH:mm:ss
 */
function toBeijingStr(date) {
  const bj = new Date(date.getTime() + BEIJING_OFFSET_MS);
  // toISOString 得到的是"偏移后时刻"的 UTC 表示，其年月日时分正好是北京墙上时间
  return bj.toISOString().slice(0, 19);
}

/**
 * 当前北京时间字符串 YYYY-MM-DDTHH:mm:ss
 */
function beijingNowStr() {
  return toBeijingStr(new Date());
}

/**
 * 把数据库中的北京墙上时间字符串解析为绝对时间 Date。
 * 兼容已经带时区(Z / +08:00)的历史数据。
 */
function parseBeijing(str) {
  if (!str) return new Date(NaN);
  const s = String(str);
  if (s.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(s)) {
    return new Date(s);
  }
  return new Date(s + '+08:00');
}

/**
 * 格式化为用户可读的北京时间 "YYYY-MM-DD HH:mm"（用于订阅消息展示）
 */
function formatBeijingDisplay(str) {
  const d = parseBeijing(str);
  if (isNaN(d.getTime())) return '';
  const bj = new Date(d.getTime() + BEIJING_OFFSET_MS);
  return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
}

module.exports = { toBeijingStr, beijingNowStr, parseBeijing, formatBeijingDisplay };
