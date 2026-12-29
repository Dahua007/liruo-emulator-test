'use strict';
/**
 * App 登录接口（Google Play 版礼若），挂载于 /api/app-auth。
 * 与小程序账号完全独立：App 用户 source='app'，会员/宝石不互通。
 * 现有接口冻结，本文件只新增，不改任何老逻辑。
 *
 * 接口一览：
 *   POST /google               { idToken }                     Google 登录（未注册自动建号）
 *   POST /phone/send-code      { phone, type }                 type=register|login|reset
 *   POST /phone/register       { phone, code, password, nickname? }
 *   POST /phone/login-password { phone, password }
 *   POST /phone/login-code     { phone, code }                 未注册不自动建号
 *   POST /phone/reset-password { phone, code, newPassword }    重置并吊销全部 refresh
 *   POST /refresh              { refreshToken }                轮换：旧 refresh 立即失效
 *   POST /logout               { refreshToken }                吊销该 refresh（幂等）
 *
 * 登录成功统一返回 data: { token, refreshToken, expiresIn, userInfo }
 *   token 为自有 JWT，payload { userId, tv }，与现有 auth 中间件兼容（读 decoded.userId）；
 *   有效期默认 7 天（APP_ACCESS_TOKEN_TTL 可调），refresh 30 天（APP_REFRESH_TOKEN_DAYS 可调）。
 * phone 一律存 E.164（如 +8613800138000）；入参可传 +E.164，或 11 位大陆手机号（自动补 +86）。
 */
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { get, query, run, getConfig, setConfig } = require('../config/db');
const { sendSmsCode, SmsError } = require('../services/sms');
const { verifyGoogleIdToken, GoogleAuthError } = require('../services/googleAuth');

// ---------- 常量（可用环境变量覆盖，见 APP-AUTH-部署说明.md） ----------
const CODE_TTL_MS = 5 * 60 * 1000; // 验证码 5 分钟过期
const CODE_RESEND_MS = parseInt(process.env.SMS_RESEND_SECONDS || '60', 10) * 1000; // 同手机号限频间隔，默认 60 秒
const CODE_DAILY_LIMIT = parseInt(process.env.SMS_DAILY_LIMIT || '10', 10); // 同手机号每日上限
const CODE_MAX_ATTEMPTS = 5; // 单个验证码最多尝试次数
const LOGIN_MAX_FAILS = parseInt(process.env.APP_LOGIN_MAX_FAILS || '5', 10); // 连续失败上限
const LOGIN_LOCK_MS = 15 * 60 * 1000; // 锁定 15 分钟
const ACCESS_TTL = process.env.APP_ACCESS_TOKEN_TTL || '7d';
const REFRESH_DAYS = parseInt(process.env.APP_REFRESH_TOKEN_DAYS || '30', 10);
const DEFAULT_AVATAR =
  'https://thirdwx.qlogo.cn/mmopen/vi_32/POgEwh4mIHO4nibH0KlMECNjjGxQUq24ZEaGT4poC6icRiccVGKSyXwibcPq4BWmiaIGuG1icwxaQX6grC9VemZoJ8rg/132';

const CODE_TYPES = ['register', 'login', 'reset'];

// ---------- 工具 ----------
function fail(res, status, code, message) {
  return res.status(status).json({ code, message });
}

/** 归一化为 E.164；不合法返回 null。支持 +E.164 与 11 位大陆手机号。 */
function normalizePhone(input) {
  if (!input || typeof input !== 'string') return null;
  const s = input.replace(/[\s\-()]/g, '');
  if (/^1[3-9]\d{9}$/.test(s)) return '+86' + s;
  if (/^\+[1-9]\d{6,14}$/.test(s)) return s;
  return null;
}

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

/** 验证码只存 HMAC 哈希（密钥借用 JWT_SECRET），库泄露也还原不出明文码 */
function hashCode(phone, type, code) {
  return crypto
    .createHmac('sha256', process.env.JWT_SECRET || 'app-auth-dev-pepper')
    .update(`${phone}:${type}:${code}`)
    .digest('hex');
}

function timingSafeEqualHex(a, b) {
  const ba = Buffer.from(a || '', 'utf8');
  const bb = Buffer.from(b || '', 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function todayStr() {
  // 以北京时间计每日上限
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
}

function publicUser(user) {
  return {
    id: user.id,
    nickname: user.nickname,
    avatar: user.avatar,
    isVip: !!user.isVip,
    vipType: user.vipType || 0,
    vipExpireTime: user.vipExpireTime || null,
    continuousSignDays: user.continuousSignDays || 0,
    totalWorshipDays: user.totalWorshipDays || 0,
    showMonument: user.showMonument == null ? true : !!user.showMonument,
    source: user.source || 'app',
    phone: user.phone || null,
    hasPassword: !!user.password_hash
  };
}

/** 生成唯一默认昵称（与微信登录共用计数器，避免重名） */
function nextDefaultNickname() {
  let counter = getConfig('user_nickname_counter') || 100000;
  setConfig('user_nickname_counter', counter + 1);
  return `礼若用户${counter}`;
}

function createAppUser({ nickname, avatar, googleSub = null, phone = null, passwordHash = null }) {
  const now = new Date().toISOString();
  const result = run(
    `INSERT INTO users (openid, nickname, avatar, isVip, vipType, vipExpireTime,
       continuousSignDays, lastSignDate, totalWorshipDays, lastWorshipDate,
       monumentCount, showMonument, buddhaSort, inviteCount, invitedBy,
       createTime, isAdmin, sessionKey, source, google_sub, phone, password_hash, token_version)
     VALUES (NULL, ?, ?, 0, 0, NULL, 0, NULL, 0, NULL, 0, 1, NULL, 0, NULL, ?, 0, NULL,
       'app', ?, ?, ?, 0)`,
    [nickname || nextDefaultNickname(), avatar || DEFAULT_AVATAR, now, googleSub, phone, passwordHash]
  );
  return get('SELECT * FROM users WHERE id = ?', [result.lastInsertRowid]);
}

/** 签发 access JWT + refresh（refresh 只存哈希），返回登录响应 data */
function issueTokens(user) {
  const token = jwt.sign(
    { userId: user.id, tv: user.token_version || 0 },
    process.env.JWT_SECRET,
    { expiresIn: ACCESS_TTL }
  );
  const refreshToken = crypto.randomBytes(48).toString('base64url');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + REFRESH_DAYS * 24 * 60 * 60 * 1000);
  run(
    'INSERT INTO app_refresh_tokens (userId, tokenHash, expiresAt, createdAt) VALUES (?, ?, ?, ?)',
    [user.id, sha256(refreshToken), expiresAt.toISOString(), now.toISOString()]
  );
  const decoded = jwt.decode(token);
  return {
    token,
    refreshToken,
    expiresIn: decoded && decoded.exp ? decoded.exp - decoded.iat : null,
    userInfo: publicUser(user)
  };
}

function revokeAllRefresh(userId) {
  run(
    'UPDATE app_refresh_tokens SET revokedAt = ? WHERE userId = ? AND revokedAt IS NULL',
    [new Date().toISOString(), userId]
  );
}

// ---------- 登录失败锁定 ----------
function checkLoginLock(phone) {
  const row = get('SELECT * FROM app_login_locks WHERE phone = ?', [phone]);
  if (row && row.lockedUntil && new Date(row.lockedUntil) > new Date()) {
    const mins = Math.max(1, Math.ceil((new Date(row.lockedUntil) - new Date()) / 60000));
    return `登录失败次数过多，请 ${mins} 分钟后再试`;
  }
  return null;
}

function recordLoginFail(phone) {
  const now = new Date();
  const row = get('SELECT * FROM app_login_locks WHERE phone = ?', [phone]);
  const failCount = (row ? row.failCount || 0 : 0) + 1;
  const lockedUntil =
    failCount >= LOGIN_MAX_FAILS ? new Date(now.getTime() + LOGIN_LOCK_MS).toISOString() : null;
  if (row) {
    run('UPDATE app_login_locks SET failCount = ?, lockedUntil = ?, updatedAt = ? WHERE phone = ?', [
      lockedUntil ? 0 : failCount, // 锁定后计数清零，解锁后重新计
      lockedUntil,
      now.toISOString(),
      phone
    ]);
  } else {
    run('INSERT INTO app_login_locks (phone, failCount, lockedUntil, updatedAt) VALUES (?, ?, ?, ?)', [
      phone,
      lockedUntil ? 0 : failCount,
      lockedUntil,
      now.toISOString()
    ]);
  }
  return !!lockedUntil;
}

function clearLoginFails(phone) {
  run('DELETE FROM app_login_locks WHERE phone = ?', [phone]);
}

// ---------- 验证码 ----------
/**
 * 校验并消费验证码。成功返回 { ok: true }，失败返回 { ok:false, status, code, message }。
 * 每次尝试都计数，达上限即失效；成功即消费，防重放。
 */
function verifySmsCode(phone, type, code) {
  if (!code || !/^\d{6}$/.test(String(code))) {
    return { ok: false, status: 400, code: 40002, message: '验证码格式不正确' };
  }
  const row = get(
    `SELECT * FROM app_sms_codes
     WHERE phone = ? AND type = ? AND consumedAt IS NULL
     ORDER BY id DESC LIMIT 1`,
    [phone, type]
  );
  if (!row) {
    return { ok: false, status: 400, code: 40003, message: '验证码不存在或已失效，请重新获取' };
  }
  if (new Date(row.expiresAt) <= new Date()) {
    run('UPDATE app_sms_codes SET consumedAt = ? WHERE id = ?', [new Date().toISOString(), row.id]);
    return { ok: false, status: 400, code: 40004, message: '验证码已过期，请重新获取' };
  }
  if ((row.attempts || 0) >= CODE_MAX_ATTEMPTS) {
    run('UPDATE app_sms_codes SET consumedAt = ? WHERE id = ?', [new Date().toISOString(), row.id]);
    return { ok: false, status: 429, code: 42902, message: '验证码尝试次数过多，请重新获取' };
  }
  const matched = timingSafeEqualHex(row.codeHash, hashCode(phone, type, String(code)));
  if (!matched) {
    const attempts = (row.attempts || 0) + 1;
    const exhausted = attempts >= CODE_MAX_ATTEMPTS;
    run('UPDATE app_sms_codes SET attempts = ?, consumedAt = ? WHERE id = ?', [
      attempts,
      exhausted ? new Date().toISOString() : null,
      row.id
    ]);
    return {
      ok: false,
      status: 400,
      code: 40005,
      message: exhausted ? '验证码尝试次数过多，请重新获取' : '验证码不正确'
    };
  }
  run('UPDATE app_sms_codes SET consumedAt = ? WHERE id = ?', [new Date().toISOString(), row.id]);
  return { ok: true };
}

function validatePassword(password) {
  if (!password || typeof password !== 'string' || password.length < 8 || password.length > 64) {
    return '密码需为 8-64 位';
  }
  return null;
}

function findUserByPhone(phone) {
  return get("SELECT * FROM users WHERE phone = ? AND source = 'app'", [phone]);
}

// ---------- Google 登录 ----------
router.post('/google', async (req, res) => {
  try {
    const profile = await verifyGoogleIdToken(req.body && req.body.idToken);
    let user = get("SELECT * FROM users WHERE google_sub = ? AND source = 'app'", [profile.sub]);
    let isNewUser = false;
    if (!user) {
      user = createAppUser({
        nickname: profile.name || null,
        avatar: profile.picture || null,
        googleSub: profile.sub
      });
      isNewUser = true;
    }
    const data = issueTokens(user);
    data.isNewUser = isNewUser;
    return res.json({ code: 200, data });
  } catch (e) {
    if (e instanceof GoogleAuthError) return fail(res, e.status, e.code, e.message);
    console.error('[app-auth] google 登录失败:', e);
    return fail(res, 500, 500, '登录失败，请稍后再试');
  }
});

// ---------- 发送验证码 ----------
router.post('/phone/send-code', async (req, res) => {
  try {
    const phone = normalizePhone(req.body && req.body.phone);
    const type = req.body && req.body.type;
    if (!phone) return fail(res, 400, 40001, '手机号格式不正确');
    if (!CODE_TYPES.includes(type)) {
      return fail(res, 400, 40001, 'type 需为 register / login / reset');
    }

    const existing = findUserByPhone(phone);
    if (type === 'register' && existing) {
      return fail(res, 409, 40901, '该手机号已注册，请直接登录');
    }
    if (type !== 'register' && !existing) {
      return fail(res, 404, 40401, '该手机号尚未注册，请先注册');
    }

    const now = new Date();
    // 60 秒限频（同手机号，不分 type）
    const last = get(
      'SELECT * FROM app_sms_codes WHERE phone = ? ORDER BY id DESC LIMIT 1',
      [phone]
    );
    if (last && now - new Date(last.createdAt) < CODE_RESEND_MS) {
      const wait = Math.ceil((CODE_RESEND_MS - (now - new Date(last.createdAt))) / 1000);
      return fail(res, 429, 42901, `发送太频繁，请 ${wait} 秒后再试`);
    }
    // 每日上限（北京时间自然日）
    const today = todayStr();
    const sentToday = query(
      'SELECT createdAt FROM app_sms_codes WHERE phone = ?',
      [phone]
    ).filter(
      (r) =>
        new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(
          new Date(r.createdAt)
        ) === today
    ).length;
    if (sentToday >= CODE_DAILY_LIMIT) {
      return fail(res, 429, 42903, '今日验证码发送次数已达上限，请明天再试');
    }

    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    // 先落库再发送；发送失败则作废该码，避免用户拿不到码却占限频
    const inserted = run(
      `INSERT INTO app_sms_codes (phone, type, codeHash, expiresAt, attempts, createdAt)
       VALUES (?, ?, ?, ?, 0, ?)`,
      [phone, type, hashCode(phone, type, code), new Date(now.getTime() + CODE_TTL_MS).toISOString(), now.toISOString()]
    );
    try {
      await sendSmsCode(phone, code, type, CODE_TTL_MS / 60000);
    } catch (e) {
      run('UPDATE app_sms_codes SET consumedAt = ? WHERE id = ?', [
        new Date().toISOString(),
        inserted.lastInsertRowid
      ]);
      if (e instanceof SmsError) return fail(res, e.status, e.code, e.message);
      console.error('[app-auth] 短信发送失败:', e);
      return fail(res, 503, 50302, '短信发送失败，请稍后再试');
    }
    // 响应绝不回验证码明文
    return res.json({
      code: 200,
      data: { phone, type, expiresIn: CODE_TTL_MS / 1000, resendAfter: CODE_RESEND_MS / 1000 }
    });
  } catch (e) {
    console.error('[app-auth] send-code 失败:', e);
    return fail(res, 500, 500, '发送失败，请稍后再试');
  }
});

// ---------- 手机号注册 ----------
router.post('/phone/register', async (req, res) => {
  try {
    const phone = normalizePhone(req.body && req.body.phone);
    if (!phone) return fail(res, 400, 40001, '手机号格式不正确');
    const pwdErr = validatePassword(req.body && req.body.password);
    if (pwdErr) return fail(res, 400, 40006, pwdErr);
    if (findUserByPhone(phone)) {
      return fail(res, 409, 40901, '该手机号已注册，请直接登录');
    }
    const check = verifySmsCode(phone, 'register', req.body && req.body.code);
    if (!check.ok) return fail(res, check.status, check.code, check.message);

    const passwordHash = await bcrypt.hash(req.body.password, 10);
    const nickname =
      req.body.nickname && typeof req.body.nickname === 'string'
        ? req.body.nickname.trim().slice(0, 30) || null
        : null;
    const user = createAppUser({ nickname, phone, passwordHash });
    const data = issueTokens(user);
    data.isNewUser = true;
    return res.json({ code: 200, data });
  } catch (e) {
    console.error('[app-auth] register 失败:', e);
    return fail(res, 500, 500, '注册失败，请稍后再试');
  }
});

// ---------- 手机号 + 密码登录 ----------
router.post('/phone/login-password', async (req, res) => {
  try {
    const phone = normalizePhone(req.body && req.body.phone);
    if (!phone) return fail(res, 400, 40001, '手机号格式不正确');
    const lockMsg = checkLoginLock(phone);
    if (lockMsg) return fail(res, 429, 42904, lockMsg);

    const user = findUserByPhone(phone);
    // 未注册与密码错误返回同一提示，避免枚举；但仍计失败次数防撞库
    let ok = false;
    if (user && user.password_hash && typeof req.body.password === 'string') {
      ok = await bcrypt.compare(req.body.password, user.password_hash);
    } else {
      // 恒定耗时占位，减小通过响应时间枚举已注册号码的可能
      await bcrypt.compare(String(req.body.password || ''), '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinva');
    }
    if (!ok) {
      const locked = recordLoginFail(phone);
      return fail(
        res,
        locked ? 429 : 401,
        locked ? 42904 : 40102,
        locked ? '登录失败次数过多，请 15 分钟后再试' : '手机号或密码不正确'
      );
    }
    clearLoginFails(phone);
    return res.json({ code: 200, data: issueTokens(user) });
  } catch (e) {
    console.error('[app-auth] login-password 失败:', e);
    return fail(res, 500, 500, '登录失败，请稍后再试');
  }
});

// ---------- 手机号 + 验证码登录（未注册不自动建号） ----------
router.post('/phone/login-code', async (req, res) => {
  try {
    const phone = normalizePhone(req.body && req.body.phone);
    if (!phone) return fail(res, 400, 40001, '手机号格式不正确');
    const lockMsg = checkLoginLock(phone);
    if (lockMsg) return fail(res, 429, 42904, lockMsg);

    const user = findUserByPhone(phone);
    if (!user) return fail(res, 404, 40401, '该手机号尚未注册，请先注册');

    const check = verifySmsCode(phone, 'login', req.body && req.body.code);
    if (!check.ok) {
      recordLoginFail(phone);
      return fail(res, check.status, check.code, check.message);
    }
    clearLoginFails(phone);
    return res.json({ code: 200, data: issueTokens(user) });
  } catch (e) {
    console.error('[app-auth] login-code 失败:', e);
    return fail(res, 500, 500, '登录失败，请稍后再试');
  }
});

// ---------- 重置密码（验码，成功后吊销全部 refresh） ----------
router.post('/phone/reset-password', async (req, res) => {
  try {
    const phone = normalizePhone(req.body && req.body.phone);
    if (!phone) return fail(res, 400, 40001, '手机号格式不正确');
    const pwdErr = validatePassword(req.body && req.body.newPassword);
    if (pwdErr) return fail(res, 400, 40006, pwdErr);

    const user = findUserByPhone(phone);
    if (!user) return fail(res, 404, 40401, '该手机号尚未注册，请先注册');

    const check = verifySmsCode(phone, 'reset', req.body && req.body.code);
    if (!check.ok) return fail(res, check.status, check.code, check.message);

    const passwordHash = await bcrypt.hash(req.body.newPassword, 10);
    // token_version+1 为将来 access token 全量失效预留；本次按需求吊销全部 refresh
    run(
      'UPDATE users SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?',
      [passwordHash, user.id]
    );
    revokeAllRefresh(user.id);
    clearLoginFails(phone);
    return res.json({ code: 200, data: { reset: true } });
  } catch (e) {
    console.error('[app-auth] reset-password 失败:', e);
    return fail(res, 500, 500, '重置失败，请稍后再试');
  }
});

// ---------- 刷新（轮换） ----------
router.post('/refresh', async (req, res) => {
  try {
    const refreshToken = req.body && req.body.refreshToken;
    if (!refreshToken || typeof refreshToken !== 'string') {
      return fail(res, 400, 40001, '缺少 refreshToken');
    }
    const row = get('SELECT * FROM app_refresh_tokens WHERE tokenHash = ?', [sha256(refreshToken)]);
    if (!row) return fail(res, 401, 40103, '登录已过期，请重新登录');
    if (row.revokedAt) {
      // 已吊销 token 被复用：疑似泄露，吊销该用户全部 refresh
      revokeAllRefresh(row.userId);
      return fail(res, 401, 40103, '登录已过期，请重新登录');
    }
    if (new Date(row.expiresAt) <= new Date()) {
      run('UPDATE app_refresh_tokens SET revokedAt = ? WHERE id = ?', [
        new Date().toISOString(),
        row.id
      ]);
      return fail(res, 401, 40103, '登录已过期，请重新登录');
    }
    const user = get('SELECT * FROM users WHERE id = ?', [row.userId]);
    if (!user) return fail(res, 401, 40103, '登录已过期，请重新登录');

    // 轮换：先吊销旧的，再发新的
    run('UPDATE app_refresh_tokens SET revokedAt = ? WHERE id = ?', [
      new Date().toISOString(),
      row.id
    ]);
    return res.json({ code: 200, data: issueTokens(user) });
  } catch (e) {
    console.error('[app-auth] refresh 失败:', e);
    return fail(res, 500, 500, '刷新失败，请稍后再试');
  }
});

// ---------- 登出（吊销 refresh，幂等） ----------
router.post('/logout', async (req, res) => {
  try {
    const refreshToken = req.body && req.body.refreshToken;
    if (refreshToken && typeof refreshToken === 'string') {
      run(
        'UPDATE app_refresh_tokens SET revokedAt = ? WHERE tokenHash = ? AND revokedAt IS NULL',
        [new Date().toISOString(), sha256(refreshToken)]
      );
    }
    return res.json({ code: 200, data: { logout: true } });
  } catch (e) {
    console.error('[app-auth] logout 失败:', e);
    return fail(res, 500, 500, '登出失败，请稍后再试');
  }
});

module.exports = router;
