// 佛像彩蛋：周循环 / 月循环可选多个日期（最多 7 天），在选中的日期拜佛时掉落福卡
const WEEK_DAYS = ['1', '2', '3', '4', '5', '6', '7'];
const MONTH_DAYS = Array.from({ length: 31 }, (_, i) => String(i + 1));
const MAX_DAYS = 7;

// 把后台传来的彩蛋时间统一成数组：数组、JSON 字符串（旧数据）、单个值或逗号分隔
function toDateList(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return [];
    if (s[0] === '[') {
      try { list = JSON.parse(s); } catch (e) { list = []; }
    } else {
      list = s.split(',');
    }
  }
  if (!Array.isArray(list)) return list === undefined || list === null ? [] : [list];
  return list.map((v) => String(v).trim()).filter(Boolean);
}

// 校验并整理彩蛋配置：开关、循环类型（只有周 / 月）、时间（去重、合法、最多 7 个）、彩蛋类型
// 返回可直接写入数据库的对象（eggDate 存成 JSON 数组字符串，与旧的单值数据兼容）
function normalize(input) {
  input = input || {};
  const enabled = !!input.eggEnabled;
  const cycle = input.eggCycle === 'month' ? 'month' : (input.eggCycle === 'week' ? 'week' : '');
  const allowed = cycle === 'week' ? WEEK_DAYS : cycle === 'month' ? MONTH_DAYS : [];
  const seen = {};
  const dates = [];
  toDateList(input.eggDate).forEach((d) => {
    if (allowed.indexOf(d) > -1 && !seen[d] && dates.length < MAX_DAYS) {
      seen[d] = true;
      dates.push(d);
    }
  });
  return {
    eggEnabled: enabled && dates.length ? 1 : 0,
    eggCycle: cycle,
    eggDate: JSON.stringify(dates),
    eggContentType: input.eggContentType === 'lucky' ? 'lucky' : 'fuka'
  };
}

// 当前日期是否命中彩蛋时间
function matches(buddha, now) {
  if (!buddha || !buddha.eggEnabled) return false;
  const dates = toDateList(buddha.eggDate);
  if (!dates.length) return false;
  if (buddha.eggCycle === 'week') return dates.indexOf(String(now.isoWeekday())) > -1;
  if (buddha.eggCycle === 'month') return dates.indexOf(String(now.date())) > -1;
  return false;
}

// 接口下发：eggDate 转成数组给后台多选框用
function toApi(row) {
  return Object.assign({}, row, { eggDate: toDateList(row && row.eggDate) });
}

module.exports = { normalize, matches, toApi, toDateList, MAX_DAYS };
