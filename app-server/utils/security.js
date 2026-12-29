const axios = require('axios');
const { getConfig, get } = require('../config/db');
const { getAccessToken } = require('../config/wxToken');

// 获取微信appid和secret，兼容两种变量名
function getWechatConfig() {
  const appid = process.env.WX_APPID || process.env.WECHAT_APPID;
  const secret = process.env.WX_SECRET || process.env.WECHAT_SECRET;
  return { appid, secret };
}

// 文本内容安全检测（微信 msgSecCheck 2.0：需传 version=2、scene 场景值与用户 openid）
// 1.0 旧接口（只传 content）微信已停止维护，违规测试词一律返回 0，识别不出违规，故升级为 2.0
// 场景值：1 资料；2 评论；3 论坛；4 社交日志
// 判定：result.suggest 为 risky（违规）或 review（待人工复核）均拦截，pass 放行；接口调用失败时放行，避免影响正常用户
async function checkTextContent(text, options = {}) {
  const { userId, scene = 3 } = options;
  console.log('【内容安全检测】开始检测，内容长度:', text ? text.length : 0);

  // 从系统配置读取开关
  try {
    const systemConfig = getConfig('systemConfig');
    if (systemConfig && systemConfig.contentSecurityCheck !== true) {
      console.log('【内容安全检测】开关未打开，直接放行');
      return { pass: true };
    }
  } catch (e) {
    console.error('【内容安全检测】读取配置失败，直接放行:', e.message);
    return { pass: true };
  }

  if (!text || !String(text).trim()) return { pass: true };

  try {
    // 2.0 接口必须携带用户 openid（用户需在近两小时内访问过小程序）；测试账号等无 openid 的用户直接放行
    let openid = options.openid || '';
    if (!openid && userId) {
      try {
        const row = get('SELECT openid FROM users WHERE id = ?', [userId]);
        openid = row && row.openid ? row.openid : '';
      } catch (e) {
        console.error('【内容安全检测】查询用户 openid 失败:', e.message);
      }
    }
    if (!openid || String(openid).startsWith('test_')) {
      console.log('【内容安全检测】用户无 openid，直接放行');
      return { pass: true };
    }

    const access_token = await getAccessToken();
    const res = await axios.post(
      `https://api.weixin.qq.com/wxa/msg_sec_check?access_token=${access_token}`,
      {
        content: String(text).slice(0, 2500),
        version: 2,
        scene,
        openid
      },
      { timeout: 5000 }
    );

    console.log('【内容安全检测】微信返回:', JSON.stringify(res.data));

    if (res.data.errcode === 0) {
      const suggest = res.data.result && res.data.result.suggest;
      if (suggest === 'risky' || suggest === 'review') {
        console.log('【内容安全检测】内容违规，拦截:', suggest);
        return { pass: false, message: '内容不符，请重新编辑' };
      }
      console.log('【内容安全检测】内容正常，通过');
      return { pass: true };
    }
    console.error('【内容安全检测】接口错误，直接放行:', res.data);
    return { pass: true };
  } catch (error) {
    console.error('【内容安全检测】调用失败，直接放行:', error.message);
    return { pass: true };
  }
}

// 图片内容安全检测
async function checkImageContent(imageBuffer) {
  // 从系统配置读取开关
  try {
    const systemConfig = getConfig('systemConfig');
    if (systemConfig && systemConfig.contentSecurityCheck !== true) {
      return { pass: true };
    }
  } catch (e) {
    // 读取配置失败默认放行
    return { pass: true };
  }
  
  try {
    const { appid, secret } = getWechatConfig();
    
    const tokenRes = await axios.get('https://api.weixin.qq.com/cgi-bin/token', {
      params: {
        grant_type: 'client_credential',
        appid: appid,
        secret: secret
      }
    });
    
    // 获取token失败，直接放行
    if (tokenRes.data.errcode && tokenRes.data.errcode !== 0) {
      console.error('获取access_token失败:', tokenRes.data);
      return { pass: true };
    }
    
    const access_token = tokenRes.data.access_token;
    if (!access_token) {
      console.error('access_token为空');
      return { pass: true };
    }
    
    // 调用图片检测接口
    const FormData = require('form-data');
    const form = new FormData();
    form.append('media', imageBuffer, { filename: 'image.jpg' });
    
    const res = await axios.post(
      `https://api.weixin.qq.com/wxa/img_sec_check?access_token=${access_token}`,
      form,
      { headers: form.getHeaders() }
    );
    
    // errcode=0 表示内容正常
    if (res.data.errcode === 0) {
      return { pass: true };
    }
    // errcode=87014 表示内容违规
    else if (res.data.errcode === 87014) {
      return { pass: false, message: '图片内容不符，请重新上传' };
    }
    // 其他错误码，接口调用失败，直接放行
    else {
      console.error('图片安全检测接口错误:', res.data);
      return { pass: true };
    }
  } catch (error) {
    console.error('图片安全检测失败:', error);
    return { pass: true };
  }
}

// 生成随机幸运数字
function generateLotteryNumber() {
  const type = Math.random() > 0.5 ? 'dlt' : 'ssq';
  let numbers = [];
  
  if (type === 'dlt') {
    // 幸运数字
    const front = [];
    while (front.length < 5) {
      const num = Math.floor(Math.random() * 35) + 1;
      if (!front.includes(num)) front.push(num);
    }
    front.sort((a, b) => a - b);
    
    const back = [];
    while (back.length < 2) {
      const num = Math.floor(Math.random() * 12) + 1;
      if (!back.includes(num)) back.push(num);
    }
    back.sort((a, b) => a - b);
    
    numbers = [...front, ...back].map(n => n.toString().padStart(2, '0'));
    return { type: '幸运数字', numbers: numbers.join(' ') };
  } else {
    // 幸运数字
    const red = [];
    while (red.length < 6) {
      const num = Math.floor(Math.random() * 33) + 1;
      if (!red.includes(num)) red.push(num);
    }
    red.sort((a, b) => a - b);
    
    const blue = Math.floor(Math.random() * 16) + 1;
    
    numbers = [...red, blue].map(n => n.toString().padStart(2, '0'));
    return { type: '幸运数字', numbers: numbers.join(' ') };
  }
}

module.exports = { checkTextContent, checkImageContent, generateLotteryNumber };