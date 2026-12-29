// 签到模块「每日一语」：后台配置 txt 文件，一行展示一天，每日 0 点（北京时间）切换
const DAY_MS = 24 * 60 * 60 * 1000;
const TZ_OFFSET = 8 * 60 * 60 * 1000;

function pad(n) {
  return n < 10 ? '0' + n : String(n);
}

// 时间戳对应的北京时间日期「YYYY-MM-DD」
function dateStr(ts) {
  const d = new Date(ts + TZ_OFFSET);
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
}

// 「YYYY-MM-DD」转为当天 0 点的时间戳，格式不对返回 NaN
function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

// 解析 txt 文件内容：去掉 BOM，按行拆分，去掉首尾空白与空行
function parseText(buffer) {
  let text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer || '');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  return text.split(/\r\n|\r|\n/).map((line) => line.trim()).filter((line) => line);
}

// 当前展示信息：共几行、今日是第几行（从 1 开始）、今日文案；未配置返回 null
// 从上传当天开始按行数循环取：上传当天第一行，第二天第二行……取完最后一行后回到第一行
function meta(signText, now) {
  if (!signText || !Array.isArray(signText.lines) || !signText.lines.length) return null;
  const count = signText.lines.length;
  const start = parseDate(signText.startDate);
  const days = isNaN(start) ? 0 : Math.floor((parseDate(dateStr(now || Date.now())) - start) / DAY_MS);
  const index = ((days % count) + count) % count;
  return {
    count,
    dayIndex: index + 1,
    text: signText.lines[index],
    startDate: isNaN(start) ? '' : signText.startDate
  };
}

module.exports = { dateStr, parseDate, parseText, meta };
