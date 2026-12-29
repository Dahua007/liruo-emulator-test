const axios = require('axios');

// access_token 缓存
let tokenCache = {
  token: '',
  expireTime: 0
};

/**
 * 获取微信 access_token（带缓存，提前5分钟刷新）
 */
async function getAccessToken() {
  // 缓存未过期直接返回
  if (tokenCache.token && Date.now() < tokenCache.expireTime) {
    return tokenCache.token;
  }

  const appid = process.env.WECHAT_APPID || process.env.WX_APPID;
  const secret = process.env.WECHAT_SECRET || process.env.WX_SECRET;

  if (!appid || !secret || appid === 'your_wx_appid') {
    throw new Error('微信 AppID/AppSecret 未配置，请在 .env 中设置 WECHAT_APPID 和 WECHAT_SECRET');
  }

  const res = await axios.get('https://api.weixin.qq.com/cgi-bin/token', {
    params: {
      grant_type: 'client_credential',
      appid: appid,
      secret: secret
    },
    timeout: 10000
  });

  if (res.data.access_token) {
    tokenCache = {
      token: res.data.access_token,
      expireTime: Date.now() + (res.data.expires_in - 300) * 1000
    };
    console.log('[wxToken] access_token 刷新成功，有效期至', new Date(tokenCache.expireTime).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }));
    return tokenCache.token;
  } else {
    throw new Error('获取 access_token 失败: ' + JSON.stringify(res.data));
  }
}

module.exports = { getAccessToken };
