/**
 * 数据库升级脚本
 * 给现有数据库添加 book_categories 表，以及 books 表的新字段
 * 执行方式：node upgrade-db.js
 */

const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

const dbPath = path.join(__dirname, 'chanlin.db');

async function upgradeDB() {
  const SQL = await initSqlJs();
  
  // 读取现有数据库
  let db;
  if (fs.existsSync(dbPath)) {
    const fileBuffer = fs.readFileSync(dbPath);
    db = new SQL.Database(fileBuffer);
    console.log('✅ 已加载现有数据库');
  } else {
    db = new SQL.Database();
    console.log('✅ 创建新数据库');
  }
  
  try {
    // 1. 创建 book_categories 表
    db.run(`
      CREATE TABLE IF NOT EXISTS book_categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT,
        sort INTEGER DEFAULT 0,
        status INTEGER DEFAULT 1,
        createTime TEXT
      )
    `);
    console.log('✅ book_categories 表已创建/已存在');
    
    // 2. 给 books 表加 categoryId 字段
    try {
      db.run("ALTER TABLE books ADD COLUMN categoryId INTEGER");
      console.log('✅ books 表已添加 categoryId 字段');
    } catch (e) {
      if (e.message.includes('duplicate column name')) {
        console.log('ℹ️  books 表已有 categoryId 字段，跳过');
      } else {
        throw e;
      }
    }
    
    // 3. 给 books 表加 fileType 字段
    try {
      db.run("ALTER TABLE books ADD COLUMN fileType TEXT");
      console.log('✅ books 表已添加 fileType 字段');
    } catch (e) {
      if (e.message.includes('duplicate column name')) {
        console.log('ℹ️  books 表已有 fileType 字段，跳过');
      } else {
        throw e;
      }
    }
    
    // 4. 给 books 表加 fileUrl 字段
    try {
      db.run("ALTER TABLE books ADD COLUMN fileUrl TEXT");
      console.log('✅ books 表已添加 fileUrl 字段');
    } catch (e) {
      if (e.message.includes('duplicate column name')) {
        console.log('ℹ️  books 表已有 fileUrl 字段，跳过');
      } else {
        throw e;
      }
    }
    
    // 5. 插入默认分类
    const countResult = db.exec("SELECT COUNT(*) as count FROM book_categories");
    const count = countResult[0].values[0][0];
    if (count === 0) {
      db.run(`
        INSERT INTO book_categories (name, sort, status, createTime)
        VALUES (?, ?, 1, ?)
      `, ['默认分类', 1, new Date().toISOString()]);
      console.log('✅ 已插入默认分类');
    } else {
      console.log(`ℹ️  已有 ${count} 个分类，跳过插入默认分类`);
    }
    
    // 保存到文件
    const data = db.export();
    const buffer = Buffer.from(data);
    fs.writeFileSync(dbPath, buffer);
    console.log('✅ 数据库已保存到文件');
    
    console.log('\n🎉 数据库升级完成！');
    
  } catch (error) {
    console.error('❌ 升级失败:', error.message);
    throw error;
  } finally {
    db.close();
  }
}

upgradeDB().catch(err => {
  console.error('升级失败:', err);
  process.exit(1);
});
