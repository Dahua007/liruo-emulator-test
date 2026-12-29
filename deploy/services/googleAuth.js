'use strict';
/**
 * Google ID token 验票（Sign in with Google，Android App 端拿到 idToken 后传服务端）。
 *
 * 实现方式：拉取 Google 公开证书 https://www.googleapis.com/oauth2/v1/certs（kid -> PEM），
 * 用 jsonwebtoken 按 RS256 验签，并校验 aud / iss / exp。不依赖 google-auth-library。
 * 证书按 Cache-Control 缓存（默认 1 小时）；kid 未命中时强制刷新一次（密钥轮换）。
 *
 * 环境变量：
 *   GOOGLE_OAUTH_CLIENT_ID  必填。Google Cloud 控制台的 OAuth 2.0「Web 应用」Client ID
 *                           （Android 端 requestIdToken 用的就是这个 Web Client ID）。
 *                           支持逗号分隔多个（多环境/多应用），aud 命中任意一个即可。
 * 未配置时抛 code=50301 的明确错误，路由层原样返回，方便 App 端区分「未开通」与「验票失败」。
 */
const axios = require('axios');
const jwt = require('jsonwebtoken');

const CERTS_URL = 'https://www.googleapis.com/oauth2/v1/certs';
const VALID_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

class GoogleAuthError extends Error {
  constructor(code, status, message) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

let certCache = { certs: null, expiresAt: 0 };

async function fetchCerts(force = false) {
  if (!force && certCache.certs && Date.now() < certCache.expiresAt) {
    return certCache.certs;
  }
  const res = await axios.get(CERTS_URL, { timeout: 10000 });
  let maxAgeMs = 60 * 60 * 1000;
  const cc = res.headers && res.headers['cache-control'];
  const m = cc && /max-age=(\d+)/.exec(cc);
  if (m) maxAgeMs = parseInt(m[1], 10) * 1000;
  certCache = { certs: res.data, expiresAt: Date.now() + maxAgeMs };
  return certCache.certs;
}

function allowedAudiences() {
  return (process.env.GOOGLE_OAUTH_CLIENT_ID || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 校验 Google ID token，成功返回 { sub, email, emailVerified, name, picture }。
 * 失败抛 GoogleAuthError：50301 未配置 / 40101 验票失败 / 50303 拉证书失败（网络）。
 */
async function verifyGoogleIdToken(idToken) {
  const audiences = allowedAudiences();
  if (!audiences.length) {
    throw new GoogleAuthError(50301, 503, 'Google 登录未配置（缺少 GOOGLE_OAUTH_CLIENT_ID）');
  }
  if (!idToken || typeof idToken !== 'string') {
    throw new GoogleAuthError(40001, 400, '缺少 idToken');
  }

  const decoded = jwt.decode(idToken, { complete: true });
  if (!decoded || !decoded.header || !decoded.header.kid) {
    throw new GoogleAuthError(40101, 401, 'Google 登录凭证无效');
  }
  if (decoded.header.alg !== 'RS256') {
    throw new GoogleAuthError(40101, 401, 'Google 登录凭证无效');
  }

  let certs;
  try {
    certs = await fetchCerts(false);
    if (!certs[decoded.header.kid]) {
      certs = await fetchCerts(true); // 密钥轮换：强制刷新一次
    }
  } catch (e) {
    throw new GoogleAuthError(50303, 503, 'Google 登录服务暂时不可用，请稍后再试');
  }
  const pem = certs[decoded.header.kid];
  if (!pem) {
    throw new GoogleAuthError(40101, 401, 'Google 登录凭证无效');
  }

  let payload;
  try {
    // jsonwebtoken 校验签名 + exp；aud/iss 下面手动校验（aud 支持多值）
    payload = jwt.verify(idToken, pem, { algorithms: ['RS256'] });
  } catch (e) {
    throw new GoogleAuthError(40101, 401, 'Google 登录凭证无效或已过期');
  }
  if (!VALID_ISSUERS.includes(payload.iss)) {
    throw new GoogleAuthError(40101, 401, 'Google 登录凭证无效');
  }
  if (!audiences.includes(payload.aud)) {
    throw new GoogleAuthError(40101, 401, 'Google 登录凭证与本应用不匹配');
  }
  if (!payload.sub) {
    throw new GoogleAuthError(40101, 401, 'Google 登录凭证无效');
  }

  return {
    sub: String(payload.sub),
    email: payload.email || null,
    emailVerified: payload.email_verified === true || payload.email_verified === 'true',
    name: payload.name || null,
    picture: payload.picture || null
  };
}

module.exports = { verifyGoogleIdToken, GoogleAuthError };
