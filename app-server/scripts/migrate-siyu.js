// 一次性迁移：创建「私语」表 siyu
// 用法（sql.js 为内存库，必须先停服再执行，执行完再启动，否则运行中的内存库会覆盖文件）：
//   pm2 stop chanlin-server
//   node scripts/migrate-siyu.js
//   pm2 start chanlin-server
// 说明：正常重启服务时 db.js 也会自动 CREATE TABLE IF NOT EXISTS，本脚本用于显式建表/核对。
const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

const dbPath = path.join(__dirname, '../chanlin.db');

(async () => {
  if (!fs.existsSync(dbPath)) {
    console.log('未找到数据库文件:', dbPath, '（首次启动会自动建表，无需迁移）');
    process.exit(0);
  }
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(dbPath));

  const exist = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='siyu'");
  const had = exist.length > 0;
  console.log(had ? 'siyu 表已存在，跳过创建' : 'siyu 表不存在，开始创建...');

  db.run(`
    CREATE TABLE IF NOT EXISTS siyu (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      title TEXT,
      content TEXT,
      severity TEXT DEFAULT 'mild',
      status TEXT DEFAULT 'active',
      resolveReason TEXT,
      createTime TEXT,
      resolveTime TEXT,
      updateTime TEXT
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_siyu_user_status ON siyu(userId, status)`);

  const data = db.export();
  fs.writeFileSync(dbPath, Buffer.from(data));

  const cols = db.exec('PRAGMA table_info(siyu)')[0].values.map(r => r[1]);
  console.log('siyu 最终列:', cols.join(', '));
  db.close();
  console.log(had ? '完成（结构已确认）' : '迁移完成，已写回 chanlin.db');
})();
