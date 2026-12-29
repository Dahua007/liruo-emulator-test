'use strict';
/**
 * App 登录（Google / 手机号）所需的幂等迁移语句。
 * 被两处共用，避免两份 DDL 漂移：
 *   1. config/db.js 的 upgradeDatabase()（服务启动时自动执行）
 *   2. scripts/migrate-app-auth.js（部署时手动预跑，可选）
 * 全部语句幂等：重复执行不报错、不改已有数据。
 * 注意：ALTER ... ADD COLUMN 在字段已存在时会抛错，调用方需逐条 try/catch。
 */

// users 新增字段（只加字段，不改现有逻辑；老用户 source 默认 'miniprogram'）
const USER_COLUMNS = [
  "ALTER TABLE users ADD COLUMN source TEXT DEFAULT 'miniprogram'",
  'ALTER TABLE users ADD COLUMN google_sub TEXT',
  'ALTER TABLE users ADD COLUMN phone TEXT',
  'ALTER TABLE users ADD COLUMN password_hash TEXT',
  'ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0'
];

// 新表 + 索引（CREATE ... IF NOT EXISTS，本身幂等）
const TABLES_AND_INDEXES = [
  // phone / google_sub 唯一（部分索引：NULL 不参与唯一约束，小程序老用户不受影响）
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone) WHERE phone IS NOT NULL',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL',

  // refresh token 只存 SHA-256 哈希；轮换时旧 token 置 revokedAt，复用已吊销 token 触发全量吊销
  `CREATE TABLE IF NOT EXISTS app_refresh_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    userId INTEGER NOT NULL,
    tokenHash TEXT NOT NULL UNIQUE,
    expiresAt TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    revokedAt TEXT
  )`,
  'CREATE INDEX IF NOT EXISTS idx_app_refresh_user ON app_refresh_tokens(userId)',

  // 短信验证码只存 HMAC 哈希；attempts 为已尝试次数，consumedAt 非空表示已用/已失效
  `CREATE TABLE IF NOT EXISTS app_sms_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone TEXT NOT NULL,
    type TEXT NOT NULL,
    codeHash TEXT NOT NULL,
    expiresAt TEXT NOT NULL,
    attempts INTEGER DEFAULT 0,
    consumedAt TEXT,
    createdAt TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_app_sms_phone_type ON app_sms_codes(phone, type, createdAt)',

  // 登录失败锁定（同手机号连续失败达上限锁 15 分钟），落表以便进程重启不失效
  `CREATE TABLE IF NOT EXISTS app_login_locks (
    phone TEXT PRIMARY KEY,
    failCount INTEGER DEFAULT 0,
    lockedUntil TEXT,
    updatedAt TEXT
  )`
];

/**
 * @param {(sql: string) => void} runSql 执行一条 DDL（抛错表示字段已存在等，由本函数吞掉）
 * @returns {{addedColumns: string[]}} 本次实际新增的 users 字段名
 */
function applyAppAuthSchema(runSql) {
  const addedColumns = [];
  for (const sql of USER_COLUMNS) {
    try {
      runSql(sql);
      addedColumns.push(sql.match(/ADD COLUMN (\w+)/)[1]);
    } catch (e) {
      // 字段已存在，忽略（幂等）
    }
  }
  for (const sql of TABLES_AND_INDEXES) {
    try {
      runSql(sql);
    } catch (e) {
      // 索引/表已存在或历史数据冲突时不阻断启动；应用层仍有唯一性校验兜底
      console.error('[app-auth] schema 语句执行失败（已跳过）:', sql.slice(0, 80), e.message);
    }
  }
  return { addedColumns };
}

module.exports = { USER_COLUMNS, TABLES_AND_INDEXES, applyAppAuthSchema };
