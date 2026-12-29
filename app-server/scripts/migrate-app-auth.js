'use strict';
/**
 * App 登录迁移脚本（幂等，可重复执行）。
 *
 * 用法（在 server-app 目录）：
 *   node scripts/migrate-app-auth.js            # 对 ./chanlin.db 执行
 *   DB_PATH=/path/to/chanlin.db node scripts/migrate-app-auth.js
 *
 * 说明：服务启动时 config/db.js 的 upgradeDatabase() 也会自动执行同一套迁移，
 * 本脚本用于部署前预跑/核查。执行前请先备份 chanlin.db；服务运行中不要跑本脚本
 * （sql.js 是内存库 + 定时落盘，外部改文件会被进程内旧数据覆盖）。
 * 只加字段/建新表/建索引，不修改、不删除任何现有数据。
 */
const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const { applyAppAuthSchema } = require('../services/appAuthSchema');

async function main() {
  const dbPath = process.env.DB_PATH || path.join(__dirname, '../chanlin.db');
  if (!fs.existsSync(dbPath)) {
    console.error(`数据库文件不存在: ${dbPath}`);
    process.exit(1);
  }
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(dbPath));

  const { addedColumns } = applyAppAuthSchema((sql) => db.run(sql));
  console.log(
    addedColumns.length
      ? `users 新增字段: ${addedColumns.join(', ')}`
      : 'users 字段已齐全，无新增'
  );

  // 核查结果
  const cols = db.exec('PRAGMA table_info(users)')[0].values.map((r) => r[1]);
  const need = ['source', 'google_sub', 'phone', 'password_hash', 'token_version'];
  console.log('users 字段核查:', need.map((c) => `${c}=${cols.includes(c) ? 'OK' : 'MISSING'}`).join(' '));
  for (const t of ['app_refresh_tokens', 'app_sms_codes', 'app_login_locks']) {
    const r = db.exec(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='${t}'`
    );
    console.log(`表 ${t}: ${r.length && r[0].values.length ? 'OK' : 'MISSING'}`);
  }
  const idx = db.exec(
    "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_users_phone','idx_users_google_sub')"
  );
  console.log('唯一索引:', idx.length ? idx[0].values.map((r) => r[0]).join(', ') : '(无)');

  fs.writeFileSync(dbPath, Buffer.from(db.export()));
  db.close();
  console.log(`迁移完成，已写回 ${dbPath}`);
}

main().catch((e) => {
  console.error('迁移失败:', e);
  process.exit(1);
});
