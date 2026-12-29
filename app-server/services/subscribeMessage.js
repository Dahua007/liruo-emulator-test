const axios = require('axios');
const { getAccessToken } = require('../config/wxToken');
const { formatBeijingDisplay } = require('../utils/beijingTime');

// 纪念日提醒模板ID
const TEMPLATE_ID = 'hmdwrCBuPAPudgqle0huX4Y16qbqFoOLRT5ITwLTH-M';

// 模板字段映射（根据公众平台模板详情配置）
// 关键词顺序：名称、时间、温馨提示
// 如果发送报47003错误，用 node server/scripts/getTemplateDetail.js 查看真实字段名
const TEMPLATE_FIELDS = {
  name: 'thing1',       // 名称
  time: 'time2',        // 时间
  tip: 'thing3'         // 温馨提示
};

/**
 * 发送纪念日提醒订阅消息
 * @param {string} openid 用户openid
 * @param {object} reminder 纪念日记录 { title, content, remindTime }
 * @param {string} [page] 点击跳转页面
 * @returns {Promise<object>} 微信接口返回结果
 */
async function sendAnniversaryReminder(openid, reminder, page = 'pages/anniversary/index') {
  const accessToken = await getAccessToken();

  // 格式化时间为北京时间（库中存的是北京墙上时间，避免按服务器本地时区误解析）
  const timeStr = formatBeijingDisplay(reminder.remindTime);

  // 温馨提示内容
  const tipText = reminder.content ? reminder.content : '您设置的提醒到了，尽快处理哦';

  const data = {};
  data[TEMPLATE_FIELDS.name] = { value: reminder.title.substring(0, 20) };
  data[TEMPLATE_FIELDS.time] = { value: timeStr };
  data[TEMPLATE_FIELDS.tip] = { value: tipText.substring(0, 20) };

  const postData = {
    touser: openid,
    template_id: TEMPLATE_ID,
    page: page,
    miniprogram_state: process.env.WX_MINI_STATE || 'formal',
    lang: 'zh_CN',
    data: data
  };

  const res = await axios.post(
    `https://api.weixin.qq.com/cgi-bin/message/subscribe/send?access_token=${accessToken}`,
    postData,
    { timeout: 10000, headers: { 'Content-Type': 'application/json' } }
  );

  if (res.data.errcode === 0) {
    console.log(`[订阅消息] 发送成功: openid=${openid}, title=${reminder.title}`);
    return res.data;
  } else {
    console.error(`[订阅消息] 发送失败:`, res.data);
    const err = new Error(res.data.errmsg || '发送失败');
    err.errcode = res.data.errcode;
    throw err;
  }
}

module.exports = { sendAnniversaryReminder, TEMPLATE_ID, TEMPLATE_FIELDS };
