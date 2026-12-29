// 一次性迁移：为 bodhi_records 旧表补齐 地址/快递/奖励 等后加字段
// 用法（重要：必须先停服再执行，执行完再启动，否则运行中的内存库会把文件覆盖回去）：
//   pm2 stop chanlin-server
//   node scripts/migrate-bodhi-address.js
//   pm2 start chanlin-server
const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

const dbPath = path.join(__dirname, '../chanlin.db');

const NEED_COLUMNS = [
  ['rewardId', 'INTEGER'],
  ['rewardName', 'TEXT'],
  ['rewardImage', 'TEXT'],
  ['startDate', 'TEXT'],
  ['endDate', 'TEXT'],
  ['receiverName', 'TEXT'],
  ['receiverPhone', 'TEXT'],
  ['receiverRegion', 'TEXT'],
  ['receiverAddress', 'TEXT'],
  ['expressCompany', 'TEXT'],
  ['expressNo', 'TEXT']
];

(async () => {
  if (!fs.existsSync(dbPath)) {
    console.log('未找到数据库文件:', dbPath);
    process.exit(1);
  }
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(dbPath));

  // 现有列
  const info = db.exec('PRAGMA table_info(bodhi_records)');
  if (!info.length) {
    console.log('bodhi_records 表不存在，无需迁移（首次启动会自动建表）');
    process.exit(0);
  }
  const existing = new Set(info[0].values.map(r => r[1]));
  console.log('现有列:', [...existing].join(', '));

  let added = 0;
  NEED_COLUMNS.forEach(([col, type]) => {
    if (!existing.has(col)) {
      db.run(`ALTER TABLE bodhi_records ADD COLUMN ${col} ${type}`);
      console.log('已补列:', col, type);
      added++;
    }
  });

  if (added > 0) {
    const data = db.export();
    fs.writeFileSync(dbPath, Buffer.from(data));
    console.log(`迁移完成，共补 ${added} 个字段，已写回 chanlin.db`);
  } else {
    console.log('所有字段均已存在，无需迁移');
  }

  //打印最终结构确认
  const after = db.exec('PRAGMA table_info(bodhi_records)')[0].values.map(r => r[1]);
  console.log('最终列:', after.join(', '));
  db.close();
})();
