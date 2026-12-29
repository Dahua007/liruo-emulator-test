/**
 * 数据迁移脚本：从lowdb (db.json) 迁移到 SQLite (chanlin.db)
 * 使用方法：node migrate.js
 */

const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');

// 文件路径
const dbJsonPath = path.join(__dirname, 'db.json');
const dbSqlitePath = path.join(__dirname, 'chanlin.db');

// 读取旧数据
const oldData = JSON.parse(fs.readFileSync(dbJsonPath, 'utf8'));

async function migrate() {
  console.log('开始数据迁移...');
  
  const SQL = await initSqlJs();
  
  // 创建新数据库
  const db = new SQL.Database();
  
  // 创建所有表
  createTables(db);
  console.log('✅ 表结构创建完成');
  
  // 导入数据
  await importData(db);
  console.log('✅ 数据导入完成');
  
  // 保存到文件
  const data = db.export();
  const buffer = Buffer.from(data);
  fs.writeFileSync(dbSqlitePath, buffer);
  console.log('✅ 数据库文件已保存：' + dbSqlitePath);
  
  console.log('\n🎉 数据迁移完成！');
  
  // 统计
  console.log('\n📊 迁移数据统计：');
  console.log('  用户数：' + oldData.users?.length || 0);
  console.log('  管理员数：' + oldData.admins?.length || 0);
  console.log('  神佛数：' + oldData.buddhas?.length || 0);
  console.log('  每日推荐：' + oldData.dailyRecommend?.length || 0);
  console.log('  经书数：' + oldData.books?.length || 0);
  console.log('  音乐数：' + oldData.musics?.length || 0);
  console.log('  纪念卡数：' + oldData.monuments?.length || 0);
  console.log('  订单数：' + oldData.orders?.length || 0);
  console.log('  反馈数：' + oldData.feedbacks?.length || 0);
}

function createTables(db) {
  // 用户表
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      openid TEXT UNIQUE,
      nickname TEXT,
      avatar TEXT,
      isVip INTEGER DEFAULT 0,
      vipExpireTime TEXT,
      continuousSignDays INTEGER DEFAULT 0,
      lastSignDate TEXT,
      totalWorshipDays INTEGER DEFAULT 0,
      lastWorshipDate TEXT,
      monumentCount INTEGER DEFAULT 0,
      showMonument INTEGER DEFAULT 1,
      buddhaSort TEXT,
      inviteCount INTEGER DEFAULT 0,
      invitedBy INTEGER,
      createTime TEXT,
      isAdmin INTEGER DEFAULT 0
    )
  `);
  
  // 管理员表
  db.run(`
    CREATE TABLE IF NOT EXISTS admins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE,
      password TEXT,
      nickname TEXT,
      createTime TEXT
    )
  `);
  
  // 配置表
  db.run(`
    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `);
  
  // 神佛表
  db.run(`
    CREATE TABLE IF NOT EXISTS buddhas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      image TEXT,
      cardImage TEXT,
      lampImage TEXT,
      sort INTEGER DEFAULT 0,
      isFree INTEGER DEFAULT 0,
      eggEnabled INTEGER DEFAULT 0,
      eggType TEXT,
      eggCycle INTEGER,
      eggDate TEXT,
      eggContentType TEXT,
      status INTEGER DEFAULT 1
    )
  `);
  
  // 每日推荐
  db.run(`
    CREATE TABLE IF NOT EXISTS daily_recommend (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      subtitle TEXT,
      image TEXT,
      content TEXT,
      link TEXT,
      onlineTime TEXT,
      offlineTime TEXT,
      status INTEGER DEFAULT 1,
      sort INTEGER DEFAULT 0
    )
  `);
  
  // 经书
  db.run(`
    CREATE TABLE IF NOT EXISTS books (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      cover TEXT,
      author TEXT,
      pdfUrl TEXT,
      description TEXT,
      content TEXT,
      status INTEGER DEFAULT 1,
      createTime TEXT
    )
  `);
  
  // 音乐
  db.run(`
    CREATE TABLE IF NOT EXISTS musics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      cover TEXT,
      url TEXT,
      artist TEXT,
      duration TEXT,
      status INTEGER DEFAULT 1,
      createTime TEXT
    )
  `);
  
  // 用户行为记录
  db.run(`
    CREATE TABLE IF NOT EXISTS user_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      type TEXT,
      buddhaId INTEGER,
      monumentId INTEGER,
      count INTEGER DEFAULT 1,
      date TEXT,
      createTime TEXT,
      extra TEXT
    )
  `);
  
  // 用户福卡
  db.run(`
    CREATE TABLE IF NOT EXISTS user_fukas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      buddhaId INTEGER,
      buddhaName TEXT,
      buddhaImage TEXT,
      type TEXT,
      background TEXT,
      blessing TEXT,
      date TEXT,
      lotteryType TEXT,
      numbers TEXT,
      createTime TEXT
    )
  `);
  
  // 用户祈福
  db.run(`
    CREATE TABLE IF NOT EXISTS user_prayers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      buddhaId INTEGER,
      buddhaName TEXT,
      buddhaImage TEXT,
      content TEXT,
      blessing TEXT,
      createTime TEXT
    )
  `);
  
  // 纪念卡
  db.run(`
    CREATE TABLE IF NOT EXISTS monuments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      name TEXT,
      image TEXT,
      birthDate TEXT,
      deathDate TEXT,
      content TEXT,
      createTime TEXT,
      updateTime TEXT
    )
  `);
  
  // 纪念照片
  db.run(`
    CREATE TABLE IF NOT EXISTS monument_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      monumentId INTEGER,
      userId INTEGER,
      url TEXT,
      type TEXT,
      createTime TEXT
    )
  `);
  
  // 反馈
  db.run(`
    CREATE TABLE IF NOT EXISTS feedbacks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      nickname TEXT,
      content TEXT,
      images TEXT,
      contact TEXT,
      createTime TEXT,
      status INTEGER DEFAULT 0
    )
  `);
  
  // 订单
  db.run(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      userId INTEGER,
      type TEXT,
      price REAL DEFAULT 0,
      status INTEGER DEFAULT 0,
      createTime TEXT,
      payTime TEXT
    )
  `);
}

async function importData(db) {
  // 1. 导入管理员
  if (oldData.admins && oldData.admins.length > 0) {
    for (const admin of oldData.admins) {
      db.run(`
        INSERT INTO admins (id, username, password, nickname, createTime)
        VALUES (?, ?, ?, ?, ?)
      `, [
        admin.id,
        admin.username,
        admin.password,
        admin.nickname || '',
        admin.createTime || new Date().toISOString()
      ]);
    }
    console.log('  导入管理员：' + oldData.admins.length + ' 条');
  }
  
  // 2. 导入用户
  if (oldData.users && oldData.users.length > 0) {
    for (const user of oldData.users) {
      db.run(`
        INSERT INTO users (id, openid, nickname, avatar, isVip, vipExpireTime, continuousSignDays, lastSignDate, totalWorshipDays, lastWorshipDate, monumentCount, showMonument, buddhaSort, inviteCount, invitedBy, createTime, isAdmin)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        user.id,
        user.openid,
        user.nickname || '',
        user.avatar || '',
        user.isVip ? 1 : 0,
        user.vipExpireTime || null,
        user.continuousSignDays || 0,
        user.lastSignDate || null,
        user.totalWorshipDays || 0,
        user.lastWorshipDate || null,
        user.monumentCount || 0,
        user.showMonument !== false ? 1 : 0,
        user.buddhaSort ? JSON.stringify(user.buddhaSort) : null,
        user.inviteCount || 0,
        user.invitedBy || null,
        user.createTime || new Date().toISOString(),
        user.isAdmin ? 1 : 0
      ]);
    }
    console.log('  导入用户：' + oldData.users.length + ' 条');
  }
  
  // 3. 导入配置
  const configs = ['homeConfig', 'chanlinConfig', 'fukaConfig', 'systemConfig'];
  for (const key of configs) {
    if (oldData[key]) {
      db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, [key, JSON.stringify(oldData[key])]);
    }
  }
  console.log('  导入配置：' + configs.filter(k => oldData[k]).length + ' 项');
  
  // 4. 导入神佛
  if (oldData.buddhas && oldData.buddhas.length > 0) {
    for (const b of oldData.buddhas) {
      db.run(`
        INSERT INTO buddhas (id, name, image, cardImage, lampImage, sort, isFree, eggEnabled, eggType, eggCycle, eggDate, eggContentType, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        b.id,
        b.name || '',
        b.image || '',
        b.cardImage || '',
        b.lampImage || '',
        b.sort || 0,
        b.isFree ? 1 : 0,
        b.eggEnabled ? 1 : 0,
        b.eggType || null,
        b.eggCycle || null,
        b.eggDate || null,
        b.eggContentType || 'fuka',
        b.status !== false ? 1 : 0
      ]);
    }
    console.log('  导入神佛：' + oldData.buddhas.length + ' 条');
  }
  
  // 5. 导入每日推荐
  if (oldData.dailyRecommend && oldData.dailyRecommend.length > 0) {
    for (const r of oldData.dailyRecommend) {
      db.run(`
        INSERT INTO daily_recommend (id, title, subtitle, image, content, link, onlineTime, offlineTime, status, sort)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        r.id,
        r.title || '',
        r.subtitle || '',
        r.image || '',
        r.content || '',
        r.link || '',
        r.onlineTime || new Date().toISOString(),
        r.offlineTime || null,
        r.status !== false ? 1 : 0,
        r.sort || 0
      ]);
    }
    console.log('  导入每日推荐：' + oldData.dailyRecommend.length + ' 条');
  }
  
  // 6. 导入经书
  if (oldData.books && oldData.books.length > 0) {
    for (const b of oldData.books) {
      db.run(`
        INSERT INTO books (id, title, cover, author, pdfUrl, description, content, status, createTime)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        b.id,
        b.title || '',
        b.cover || '',
        b.author || '',
        b.pdfUrl || '',
        b.description || '',
        b.content || '',
        b.status !== false ? 1 : 0,
        b.createTime || new Date().toISOString()
      ]);
    }
    console.log('  导入经书：' + oldData.books.length + ' 条');
  }
  
  // 7. 导入音乐
  if (oldData.musics && oldData.musics.length > 0) {
    for (const m of oldData.musics) {
      db.run(`
        INSERT INTO musics (id, title, cover, url, artist, duration, status, createTime)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        m.id,
        m.title || '',
        m.cover || '',
        m.url || '',
        m.artist || '',
        m.duration || '',
        m.status !== false ? 1 : 0,
        m.createTime || new Date().toISOString()
      ]);
    }
    console.log('  导入音乐：' + oldData.musics.length + ' 条');
  }
  
  // 8. 导入用户行为记录
  if (oldData.userRecords && oldData.userRecords.length > 0) {
    for (const r of oldData.userRecords) {
      db.run(`
        INSERT INTO user_records (id, userId, type, buddhaId, monumentId, count, date, createTime, extra)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        r.id,
        r.userId,
        r.type,
        r.buddhaId || null,
        r.monumentId || null,
        r.count || 1,
        r.date || '',
        r.createTime || new Date().toISOString(),
        r.extra ? JSON.stringify(r.extra) : null
      ]);
    }
    console.log('  导入用户记录：' + oldData.userRecords.length + ' 条');
  }
  
  // 9. 导入用户福卡
  if (oldData.userFukas && oldData.userFukas.length > 0) {
    for (const f of oldData.userFukas) {
      db.run(`
        INSERT INTO user_fukas (id, userId, buddhaId, buddhaName, buddhaImage, type, background, blessing, date, lotteryType, numbers, createTime)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        f.id,
        f.userId,
        f.buddhaId || null,
        f.buddhaName || '',
        f.buddhaImage || '',
        f.type || 'fuka',
        f.background || '',
        f.blessing || '',
        f.date || '',
        f.lotteryType || null,
        f.numbers ? JSON.stringify(f.numbers) : null,
        f.createTime || new Date().toISOString()
      ]);
    }
    console.log('  导入用户福卡：' + oldData.userFukas.length + ' 条');
  }
  
  // 10. 导入用户祈福
  if (oldData.userPrayers && oldData.userPrayers.length > 0) {
    for (const p of oldData.userPrayers) {
      db.run(`
        INSERT INTO user_prayers (id, userId, buddhaId, buddhaName, buddhaImage, content, blessing, createTime)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        p.id,
        p.userId,
        p.buddhaId || null,
        p.buddhaName || '',
        p.buddhaImage || '',
        p.content || '',
        p.blessing || '',
        p.createTime || new Date().toISOString()
      ]);
    }
    console.log('  导入用户祈福：' + oldData.userPrayers.length + ' 条');
  }
  
  // 11. 导入纪念卡
  if (oldData.monuments && oldData.monuments.length > 0) {
    for (const m of oldData.monuments) {
      db.run(`
        INSERT INTO monuments (id, userId, name, image, birthDate, deathDate, content, createTime, updateTime)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        m.id,
        m.userId,
        m.name || '',
        m.image || '',
        m.birthDate || '',
        m.deathDate || '',
        m.content || '',
        m.createTime || new Date().toISOString(),
        m.updateTime || m.createTime || new Date().toISOString()
      ]);
    }
    console.log('  导入纪念卡：' + oldData.monuments.length + ' 条');
  }
  
  // 12. 导入纪念照片
  if (oldData.monumentPhotos && oldData.monumentPhotos.length > 0) {
    for (const p of oldData.monumentPhotos) {
      db.run(`
        INSERT INTO monument_photos (id, monumentId, userId, url, type, createTime)
        VALUES (?, ?, ?, ?, ?, ?)
      `, [
        p.id,
        p.monumentId,
        p.userId,
        p.url || '',
        p.type || 'image',
        p.createTime || new Date().toISOString()
      ]);
    }
    console.log('  导入纪念照片：' + oldData.monumentPhotos.length + ' 条');
  }
  
  // 13. 导入反馈
  if (oldData.feedbacks && oldData.feedbacks.length > 0) {
    for (const f of oldData.feedbacks) {
      db.run(`
        INSERT INTO feedbacks (id, userId, nickname, content, images, contact, createTime, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        f.id,
        f.userId,
        f.nickname || '',
        f.content || '',
        f.images ? JSON.stringify(f.images) : '[]',
        f.contact || '',
        f.createTime || new Date().toISOString(),
        f.status || 0
      ]);
    }
    console.log('  导入反馈：' + oldData.feedbacks.length + ' 条');
  }
  
  // 14. 导入订单
  if (oldData.orders && oldData.orders.length > 0) {
    for (const o of oldData.orders) {
      db.run(`
        INSERT INTO orders (id, userId, type, price, status, createTime, payTime)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, [
        o.id,
        o.userId,
        o.type || 'member',
        o.price || 0,
        o.status || 0,
        o.createTime || new Date().toISOString(),
        o.payTime || null
      ]);
    }
    console.log('  导入订单：' + oldData.orders.length + ' 条');
  }
}

migrate().catch(err => {
  console.error('❌ 迁移失败：', err);
  process.exit(1);
});
