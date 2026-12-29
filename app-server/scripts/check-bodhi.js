// 菩提树诊断脚本：查看配置与今日水量，排查“显示有水但浇水提示水量不够”
// 用法：node scripts/check-bodhi.js
const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

const dbPath = path.join(__dirname, '../chanlin.db');

function getTodayStr() {
  const now = new Date();
  const utc = now.getTime() + now.getTimezoneOffset() * 60000;
  const cn = new Date(utc + 8 * 3600000);
  const y = cn.getFullYear();
  const m = String(cn.getMonth() + 1).padStart(2, '0');
  const d = String(cn.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

(async () => {
  if (!fs.existsSync(dbPath)) {
    console.log('未找到数据库文件:', dbPath);
    process.exit(1);
  }
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(dbPath));

  const query = (sql, params = []) => {
    const stmt = db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  };

  console.log('=== 菩提树配置 bodhiConfig ===');
  const cfgRow = query("SELECT value FROM config WHERE key = 'bodhiConfig'")[0];
  if (!cfgRow) {
    console.log('配置不存在（接口将使用默认值：每次20g、上限33次）');
  } else {
    const cfg = JSON.parse(cfgRow.value);
    console.log(cfg);
    console.log('--- 关键字段类型检查 ---');
    console.log('waterPerTime =', cfg.waterPerTime, ' 类型:', typeof cfg.waterPerTime);
    console.log('dailyWaterLimit =', cfg.dailyWaterLimit, ' 类型:', typeof cfg.dailyWaterLimit);
    const wpt = Number(cfg.waterPerTime);
    if (!(wpt > 0)) {
      console.log('⚠️ 每次浇水消耗量不是有效正数！');
    } else if (wpt > 100) {
      console.log(`⚠️ 每次浇水消耗为 ${wpt}g，大于100g——这正是“有100g水却提示水量不够”的原因，请到后台改小（默认20g）`);
    } else {
      console.log('✅ 每次浇水消耗量正常');
    }
  }

  const today = getTodayStr();
  console.log('\n=== 今日(' + today + ') 水量记录 bodhi_daily ===');
  const daily = query('SELECT * FROM bodhi_daily WHERE date = ? ORDER BY userId', [today]);
  if (!daily.length) {
    console.log('今日无任何记录（说明今天还没有敲击木鱼成功加水）');
  } else {
    daily.forEach(r => console.log(`userId=${r.userId} 水量water=${r.water} 浇水次数waterCount=${r.waterCount}`));
  }

  console.log('\n=== 最近5条每日记录 ===');
  query('SELECT * FROM bodhi_daily ORDER BY id DESC LIMIT 5').forEach(r => {
    console.log(`userId=${r.userId} date=${r.date} water=${r.water} waterCount=${r.waterCount}`);
  });

  console.log('\n=== 进行中的养成记录 ===');
  const growing = query("SELECT id,userId,rewardName,status,totalWater,startDate FROM bodhi_records WHERE status='growing' ORDER BY id DESC LIMIT 20");
  if (!growing.length) {
    console.log('无进行中的记录');
  }
  const finalTh = cfgRow ? (JSON.parse(cfgRow.value).stages || [])[4] : 1500;
  growing.forEach(r => {
    console.log(r);
    if (Number(r.totalWater) >= Number(finalTh)) {
      console.log(`⚠️ 该记录累计${r.totalWater}g 已达到最终阈值${finalTh}g（待填地址，属正常达标）`);
    } else if (Number(r.totalWater) > 0) {
      console.log(`   进度 ${r.totalWater}/${finalTh}g，未达标，不应判为养成成功`);
    }
  });

  console.log('\n=== 最近10条养成记录（含已完成，排查旧记录残留） ===');
  query('SELECT id,userId,rewardName,status,totalWater,startDate,endDate FROM bodhi_records ORDER BY id DESC LIMIT 10')
    .forEach(r => console.log(`id=${r.id} user=${r.userId} status=${r.status} total=${r.totalWater} reward=${r.rewardName} start=${r.startDate}`));

  db.close();
})();
