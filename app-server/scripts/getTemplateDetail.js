/**
 * 查询订阅消息模板详情
 * 用法: node server/scripts/getTemplateDetail.js [模板ID]
 * 在服务器上运行（需配置好 .env 中的 WECHAT_APPID 和 WECHAT_SECRET）
 */
require('dotenv').config();
const axios = require('axios');

const TEMPLATE_ID = process.argv[2] || 'hmdwrCBuPAPudgqle0huX4Y16qbqFoOLRT5ITwLTH-M';

async function main() {
  const appid = process.env.WECHAT_APPID || process.env.WX_APPID;
  const secret = process.env.WECHAT_SECRET || process.env.WX_SECRET;

  if (!appid || !secret || appid === 'your_wx_appid') {
    console.error('请先在 .env 中配置 WECHAT_APPID 和 WECHAT_SECRET');
    process.exit(1);
  }

  // 获取 access_token
  const tokenRes = await axios.get('https://api.weixin.qq.com/cgi-bin/token', {
    params: { grant_type: 'client_credential', appid, secret }
  });

  if (!tokenRes.data.access_token) {
    console.error('获取 access_token 失败:', tokenRes.data);
    process.exit(1);
  }

  const accessToken = tokenRes.data.access_token;
  console.log('access_token 获取成功\n');

  // 获取订阅消息模板列表（订阅消息专用接口）
  const listRes = await axios.post(
    `https://api.weixin.qq.com/wxaapi/newtmpl/gettemplate?access_token=${accessToken}`,
    {}
  );

  console.log('=== 我的订阅消息模板列表 ===');
  if (listRes.data.data && listRes.data.data.length > 0) {
    listRes.data.data.forEach(t => {
      console.log(`\n模板ID: ${t.priTmplId}`);
      console.log(`标题: ${t.title}`);
      console.log(`内容: ${t.content}`);
      console.log(`类型: ${t.type === 2 ? '长期订阅' : '一次性订阅'}`);
      if (t.priTmplId === TEMPLATE_ID) {
        console.log('>>> 这是目标模板 <<<');
      }
    });
  } else {
    console.log('返回:', JSON.stringify(listRes.data, null, 2));
  }

  // 获取模板分类（可选）
  console.log('\n=== 模板字段说明 ===');
  console.log('请根据上方"内容"中的占位符确定字段名，例如:');
  console.log('  {{thing1.DATA}} → 字段名为 thing1');
  console.log('  {{time2.DATA}}  → 字段名为 time2');
  console.log('  {{date3.DATA}}  → 字段名为 date3');
  console.log('\n然后修改 server/services/subscribeMessage.js 中的 TEMPLATE_FIELDS 映射');
}

main().catch(e => { console.error(e.message); process.exit(1); });
