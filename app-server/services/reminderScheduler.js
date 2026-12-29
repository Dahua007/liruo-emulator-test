const { query, run, get } = require('../config/db');
const { sendAnniversaryReminder } = require('../services/subscribeMessage');
const { beijingNowStr, toBeijingStr, parseBeijing } = require('../utils/beijingTime');

let isRunning = false;

/**
 * 计算下一次提醒时间（输入/输出均为北京墙上时间字符串）
 */
function calculateNextRemind(remindTime, cycle) {
  const d = parseBeijing(remindTime);
  switch (cycle) {
    case 'daily':
      d.setUTCDate(d.getUTCDate() + 1);
      break;
    case 'weekly':
      d.setUTCDate(d.getUTCDate() + 7);
      break;
    case 'monthly': {
      // 按北京日期推进一个月
      const bj = new Date(d.getTime() + 8 * 3600 * 1000);
      const originalDate = bj.getUTCDate();
      bj.setUTCDate(1);
      bj.setUTCMonth(bj.getUTCMonth() + 1);
      const lastDay = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth() + 1, 0)).getUTCDate();
      bj.setUTCDate(Math.min(originalDate, lastDay));
      return toBeijingStr(new Date(bj.getTime() - 8 * 3600 * 1000));
    }
    case 'yearly': {
      const bj = new Date(d.getTime() + 8 * 3600 * 1000);
      const origMonth = bj.getUTCMonth();
      const origDate = bj.getUTCDate();
      bj.setUTCFullYear(bj.getUTCFullYear() + 1);
      // 如果是2月29日且下一年不是闰年，回退到2月28日
      if (origMonth === 1 && origDate === 29 && bj.getUTCMonth() !== 1) {
        bj.setUTCMonth(1);
        bj.setUTCDate(28);
      }
      return toBeijingStr(new Date(bj.getTime() - 8 * 3600 * 1000));
    }
    default:
      return null;
  }
  return toBeijingStr(d);
}

/**
 * 检查并发送到期的纪念日提醒
 */
async function checkAndSendReminders() {
  if (isRunning) return;
  isRunning = true;

  try {
    // 用北京墙上时间与库中 remindTime 字符串比较
    const now = beijingNowStr();

    // 查找到期、已订阅、未发送的提醒
    const dueItems = query(`
      SELECT a.*, u.openid
      FROM anniversaries a
      JOIN users u ON a.userId = u.id
      WHERE a.status = 'pending'
        AND a.subscribed = 1
        AND a.notified = 0
        AND a.remindTime <= ?
      ORDER BY a.remindTime ASC
    `, [now]);

    if (dueItems.length === 0) return;

    console.log(`[提醒任务] 发现 ${dueItems.length} 条到期提醒`);

    for (const item of dueItems) {
      try {
        // 跳过没有openid的用户
        if (!item.openid || item.openid.startsWith('test_')) {
          console.log(`[提醒任务] 跳过测试用户: ${item.title}`);
          // 仍标记为已处理，避免重复检查
          markProcessed(item);
          continue;
        }

        await sendAnniversaryReminder(item.openid, item);
        markProcessed(item);
      } catch (err) {
        console.error(`[提醒任务] 发送失败 [ID:${item.id}] ${item.title}:`, err.errcode, err.message);

        // 43101: 用户未订阅/订阅额度用完 → 需要重新订阅
        if (err.errcode === 43101) {
          if (item.cycle === 'once') {
            // 一次性：重置订阅状态，交由 /list 在用户进入时归入历史
            run(`UPDATE anniversaries SET subscribed = 0 WHERE id = ?`, [item.id]);
          } else {
            // 周期性：重置订阅状态，同时把节奏推进到下一个未来时间，
            // 避免一直卡在过去被反复扫描；用户重新授权后从下一次继续发送
            const next = nextFutureTime(item.remindTime, item.cycle, now);
            if (next) {
              run(`UPDATE anniversaries SET subscribed = 0, notified = 0, remindTime = ?, updateTime = ? WHERE id = ?`,
                [next, new Date().toISOString(), item.id]);
              console.log(`[提醒任务] 周期提醒订阅失效，已推进到 ${next} 等待重新授权 [ID:${item.id}]`);
            } else {
              run(`UPDATE anniversaries SET subscribed = 0 WHERE id = ?`, [item.id]);
            }
          }
          console.log(`[提醒任务] 用户需重新订阅 [ID:${item.id}]`);
        }
        // 40003: openid无效 → 标记为已处理避免死循环
        else if (err.errcode === 40003) {
          markProcessed(item);
        }
        // 其他错误（网络等）不标记，下次重试
      }
    }
  } catch (e) {
    console.error('[提醒任务] 异常:', e.message);
  } finally {
    isRunning = false;
  }
}

/**
 * 从给定时间按周期不断推进，直到得到一个严格晚于 now 的未来时间
 * @param {string} fromTime 起始北京墙上时间
 * @param {string} cycle 周期
 * @param {string} nowStr 当前北京墙上时间
 * @returns {string|null}
 */
function nextFutureTime(fromTime, cycle, nowStr) {
  const now = nowStr || beijingNowStr();
  let next = calculateNextRemind(fromTime, cycle);
  // 服务器曾停机跨过多个周期时，连续推进，避免重复补发多条历史提醒
  let guard = 0;
  while (next && next <= now && guard < 400) {
    next = calculateNextRemind(next, cycle);
    guard += 1;
  }
  return next;
}

/**
 * 标记提醒已处理：一次性→历史，周期性→计算下次时间
 * 长期订阅模板：用户授权一次即可持续发送，不重置subscribed
 */
function markProcessed(item) {
  const now = new Date().toISOString();

  if (item.cycle === 'once') {
    // 一次性提醒移到历史
    run(`UPDATE anniversaries SET status = 'history', notified = 1, updateTime = ? WHERE id = ?`, [now, item.id]);
  } else {
    // 周期性提醒：推进到下一个未来时间，重置通知状态，保持订阅状态（长期订阅无需重复授权）
    const nextTime = nextFutureTime(item.remindTime, item.cycle);
    if (nextTime) {
      run(`UPDATE anniversaries SET remindTime = ?, notified = 0, updateTime = ? WHERE id = ?`,
        [nextTime, now, item.id]);
      console.log(`[提醒任务] 周期性提醒下次时间: ${nextTime} [ID:${item.id}]`);
    } else {
      run(`UPDATE anniversaries SET status = 'history', notified = 1, updateTime = ? WHERE id = ?`, [now, item.id]);
    }
  }
}

/**
 * 启动定时任务
 */
function startReminderScheduler() {
  console.log('[提醒任务] 纪念日提醒定时任务已启动（每分钟检查一次）');
  // 启动后立即检查一次
  checkAndSendReminders();
  // 每分钟检查一次
  setInterval(checkAndSendReminders, 60 * 1000);
}

module.exports = { startReminderScheduler, checkAndSendReminders, calculateNextRemind, nextFutureTime };
