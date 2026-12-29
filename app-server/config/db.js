const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

// 数据库文件路径
const dbPath = path.join(__dirname, '../chanlin.db');

let db = null;

// 初始化数据库
async function initDB() {
  const SQL = await initSqlJs();
  
  // 如果数据库文件存在，加载它
  if (fs.existsSync(dbPath)) {
    const fileBuffer = fs.readFileSync(dbPath);
    db = new SQL.Database(fileBuffer);
    console.log('数据库加载成功');
    // 确保新表存在（CREATE TABLE IF NOT EXISTS）
    createTables();
  } else {
    // 不存在则创建新数据库
    db = new SQL.Database();
    console.log('新数据库创建成功');
    createTables();
    insertDefaultData();
    saveToFile();
    console.log('数据库初始化完成');
  }
  
  // 数据库字段升级（新老数据库都执行）
  upgradeDatabase();
  
  // 定期保存到文件（每30秒）
  setInterval(() => {
    saveToFile();
  }, 30000);
}

// 数据库字段升级
function upgradeDatabase() {
  // 兼容旧数据库：增加sessionKey字段（如果不存在）
  try {
    db.run(`ALTER TABLE users ADD COLUMN sessionKey TEXT`);
    console.log('已为users表增加sessionKey字段');
    saveToFile();
  } catch (e) {
    // 字段已存在，忽略
  }

  // 兼容旧数据库：增加vipType字段（0=普通用户，1=体验会员，2=正式会员）
  try {
    db.run(`ALTER TABLE users ADD COLUMN vipType INTEGER DEFAULT 0`);
    console.log('已为users表增加vipType字段');
    saveToFile();
  } catch (e) {
    // 字段已存在，忽略
  }

  // 兼容旧数据库：增加lastHomeAt字段（最近一次进入小程序首页的时间）
  try {
    db.run(`ALTER TABLE users ADD COLUMN lastHomeAt TEXT`);
    console.log('已为users表增加lastHomeAt字段');
    saveToFile();
  } catch (e) {
    // 字段已存在，忽略
  }

  // 兼容旧数据库：orders 表记录开通时的会员等级名称与周期
  try {
    db.run(`ALTER TABLE orders ADD COLUMN vipName TEXT`);
    db.run(`ALTER TABLE orders ADD COLUMN vipPeriod TEXT`);
    console.log('已为orders表增加vipName、vipPeriod字段');
    saveToFile();
  } catch (e) {
    // 字段已存在，忽略
  }

  // 兼容旧数据库：确保菩提树配置存在
  try {
    const bodhiCfg = db.exec(`SELECT value FROM config WHERE key = 'bodhiConfig'`);
    if (!bodhiCfg.length || !bodhiCfg[0].values.length) {
      const defaultBodhi = {
        stages: [100, 300, 600, 1000, 1500],
        waterPerTime: 20,
        dailyWaterLimit: 33,
        rewards: [
          { id: 1, name: '菩提手串', image: 'https://picsum.photos/id/1025/200/200', stock: 100, enabled: 1 },
          { id: 2, name: '禅意香囊', image: 'https://picsum.photos/id/1060/200/200', stock: 50, enabled: 1 }
        ]
      };
      db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, ['bodhiConfig', JSON.stringify(defaultBodhi)]);
      console.log('已插入默认菩提树配置');
      saveToFile();
    }
  } catch (e) {
    console.error('菩提树配置初始化失败', e);
  }

  // 兼容旧数据库：确保莲池配置存在
  try {
    const lotusCfg = db.exec(`SELECT value FROM config WHERE key = 'lotusConfig'`);
    if (!lotusCfg.length || !lotusCfg[0].values.length) {
      const defaultLotus = {
        stages: [100, 300, 600, 1000, 1500],
        dewPerTime: 5,
        dailyWaterLimit: 30
      };
      db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, ['lotusConfig', JSON.stringify(defaultLotus)]);
      console.log('已插入默认莲池配置');
      saveToFile();
    }
  } catch (e) {
    console.error('莲池配置初始化失败', e);
  }

  // 兼容旧数据库：为 bodhi_records 补齐地址/快递等后加字段（旧表不会被 CREATE IF NOT EXISTS 更新）
  [
    'ALTER TABLE bodhi_records ADD COLUMN rewardId INTEGER',
    'ALTER TABLE bodhi_records ADD COLUMN rewardName TEXT',
    'ALTER TABLE bodhi_records ADD COLUMN rewardImage TEXT',
    'ALTER TABLE bodhi_records ADD COLUMN startDate TEXT',
    'ALTER TABLE bodhi_records ADD COLUMN endDate TEXT',
    'ALTER TABLE bodhi_records ADD COLUMN receiverName TEXT',
    'ALTER TABLE bodhi_records ADD COLUMN receiverPhone TEXT',
    'ALTER TABLE bodhi_records ADD COLUMN receiverRegion TEXT',
    'ALTER TABLE bodhi_records ADD COLUMN receiverAddress TEXT',
    'ALTER TABLE bodhi_records ADD COLUMN expressCompany TEXT',
    'ALTER TABLE bodhi_records ADD COLUMN expressNo TEXT'
  ].forEach(sql => {
    try { db.run(sql); } catch (e) { /* 字段已存在则忽略 */ }
  });

  // 兼容旧数据库：共祭家人表增加备注名字段（主用户在「管理权限」里为被邀请的家人设置）
  try {
    db.run('ALTER TABLE monument_family ADD COLUMN remark TEXT');
    console.log('已为monument_family表增加remark字段');
    saveToFile();
  } catch (e) { /* 字段已存在则忽略 */ }

  // 兼容旧数据库：确保放生配置存在
  try {
    const releaseCfg = db.exec(`SELECT value FROM config WHERE key = 'releaseConfig'`);
    if (!releaseCfg.length || !releaseCfg[0].values.length) {
      const defaultRelease = {
        dailyLimit: 9,
        animals: [
          { id: 1, name: '鲤鱼', emoji: '🐟' },
          { id: 2, name: '金鱼', emoji: '🐠' },
          { id: 3, name: '乌龟', emoji: '🐢' },
          { id: 4, name: '热带鱼', emoji: '🐡' },
          { id: 5, name: '海豚', emoji: '🐬' },
          { id: 6, name: '螃蟹', emoji: '🦀' }
        ]
      };
      db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, ['releaseConfig', JSON.stringify(defaultRelease)]);
      console.log('已插入默认放生配置');
      saveToFile();
    }
  } catch (e) {
    console.error('放生配置初始化失败', e);
  }

  // 云堂「双人共敲」：users 表记录当前使用的木鱼皮肤（空 = 默认皮肤）
  try {
    db.run(`ALTER TABLE users ADD COLUMN muyuSkinId INTEGER`);
    console.log('已为users表增加muyuSkinId字段');
    saveToFile();
  } catch (e) {
    // 字段已存在，忽略
  }

  // 兼容旧数据库：确保云堂配置存在（背景图 / 邀请按钮文案 / 主标题 / 副标题）
  try {
    const duoCfg = db.exec(`SELECT value FROM config WHERE key = 'duoConfig'`);
    if (!duoCfg.length || !duoCfg[0].values.length) {
      const defaultDuo = { backgroundImage: '', inviteText: '邀请好友', title: '邀好友一起敲木鱼', subtitle: '放松心情，解压有趣' };
      db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, ['duoConfig', JSON.stringify(defaultDuo)]);
      console.log('已插入默认云堂配置');
      saveToFile();
    }
  } catch (e) {
    console.error('云堂配置初始化失败', e);
  }

  // 兼容旧数据库：确保木鱼皮肤配置存在（默认皮肤免费，其余用宝石兑换，兑换后永久有效）
  try {
    const skinCfg = db.exec(`SELECT value FROM config WHERE key = 'muyuSkins'`);
    if (!skinCfg.length || !skinCfg[0].values.length) {
      const defaultSkins = [{ id: 1, name: '经典木鱼', image: '', price: 0, isDefault: true }];
      db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, ['muyuSkins', JSON.stringify(defaultSkins)]);
      console.log('已插入默认木鱼皮肤配置');
      saveToFile();
    }
  } catch (e) {
    console.error('木鱼皮肤配置初始化失败', e);
  }

  // App 登录（Google/手机号）：users 加字段 + refresh/验证码/锁定表，幂等，只加不改
  // 语句定义在 services/appAuthSchema.js，与 scripts/migrate-app-auth.js 共用
  try {
    const { applyAppAuthSchema } = require('../services/appAuthSchema');
    const { addedColumns } = applyAppAuthSchema((sql) => db.run(sql));
    if (addedColumns.length) {
      console.log('已为users表增加App登录字段:', addedColumns.join(', '));
      saveToFile(); // 仅首次迁移落盘，避免每次启动多一次全库写入
    }
  } catch (e) {
    console.error('App登录字段升级失败', e);
  }
}

// 创建所有表
function createTables() {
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
      isAdmin INTEGER DEFAULT 0,
      sessionKey TEXT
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
  
  // 配置表（key-value形式，value存JSON）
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
      incenseImage TEXT,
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
  // 香炉图（禅林配置 · 佛像配置）
  try { db.run("ALTER TABLE buddhas ADD COLUMN incenseImage TEXT"); } catch (e) {}
  
  // 每日推荐
  db.run(`
    CREATE TABLE IF NOT EXISTS daily_recommend (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      subtitle TEXT,
      image TEXT,
      content TEXT,
      link TEXT,
      source TEXT DEFAULT 'custom', -- custom:自定义, official:公众号
      officialUrl TEXT, -- 公众号文章链接
      onlineTime TEXT,
      offlineTime TEXT,
      status INTEGER DEFAULT 1,
      sort INTEGER DEFAULT 0
    )
  `);
  
  // 古籍分类
  db.run(`
    CREATE TABLE IF NOT EXISTS book_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      sort INTEGER DEFAULT 0,
      status INTEGER DEFAULT 1,
      createTime TEXT
    )
  `);
  
  // 经书/古籍
  db.run(`
    CREATE TABLE IF NOT EXISTS books (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      cover TEXT,
      author TEXT,
      pdfUrl TEXT,
      description TEXT,
      content TEXT,
      categoryId INTEGER,
      fileType TEXT,
      fileUrl TEXT,
      status INTEGER DEFAULT 1,
      createTime TEXT
    )
  `);
  
  // 给旧表加字段（兼容旧数据库）
  try {
    db.run("ALTER TABLE books ADD COLUMN categoryId INTEGER");
  } catch (e) {}
  try {
    db.run("ALTER TABLE books ADD COLUMN fileType TEXT");
  } catch (e) {}
  try {
    db.run("ALTER TABLE books ADD COLUMN fileUrl TEXT");
  } catch (e) {}
  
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
  // 祈福墙：旧心愿补「分类」列（按神佛名称关键词推导，见 routes/chanlin.js）
  try { db.run("ALTER TABLE user_prayers ADD COLUMN category TEXT"); } catch (e) {}
  // 我的心愿：还愿状态（praying 祈愿中 / fulfilled 圆满）与还愿记录（方式 JSON、感恩内容、还愿时间）
  try { db.run("ALTER TABLE user_prayers ADD COLUMN status TEXT"); } catch (e) {}
  try { db.run("ALTER TABLE user_prayers ADD COLUMN fulfillWays TEXT"); } catch (e) {}
  try { db.run("ALTER TABLE user_prayers ADD COLUMN fulfillContent TEXT"); } catch (e) {}
  try { db.run("ALTER TABLE user_prayers ADD COLUMN fulfillTime TEXT"); } catch (e) {}
  // 心笺是否同步到心笺墙（1 同步 / 0 仅本人可见「我的心笺」）；历史数据默认 1，保持原来在心笺墙展示
  try { db.run("ALTER TABLE user_prayers ADD COLUMN isPublic INTEGER DEFAULT 1"); } catch (e) {}
  // 思堂：纪念卡列表缩略图（40% 尺寸，新建 / 编辑时由小程序生成上传；详情页仍用 image 原图）
  try { db.run("ALTER TABLE monuments ADD COLUMN imageThumb TEXT"); } catch (e) {}
  // 祈福墙：随喜记录（每人对同一条心愿只记一次）
  db.run(`
    CREATE TABLE IF NOT EXISTS prayer_likes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prayerId INTEGER,
      userId INTEGER,
      createTime TEXT,
      UNIQUE(prayerId, userId)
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

  // 共祭家人：被邀请进入某张纪念卡的用户及其权限（canUpload 允许上传照片至相册 / canEdit 允许编辑）
  db.run(`
    CREATE TABLE IF NOT EXISTS monument_family (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      monumentId INTEGER,
      userId INTEGER,
      canUpload INTEGER DEFAULT 0,
      canEdit INTEGER DEFAULT 0,
      remark TEXT,
      createTime TEXT
    )
  `);
  db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_monument_family ON monument_family (monumentId, userId)');

  // 共祭邀请令牌：每次「微信转发邀请家人」生成一条，path 携带 token；被邀请人打开后按令牌加入对应纪念卡
  db.run(`
    CREATE TABLE IF NOT EXISTS monument_invites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT UNIQUE,
      monumentId INTEGER,
      userId INTEGER,
      canUpload INTEGER DEFAULT 0,
      canEdit INTEGER DEFAULT 0,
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
      nickname TEXT,
      type TEXT,
      price REAL DEFAULT 0,
      status INTEGER DEFAULT 0,
      createTime TEXT,
      payTime TEXT
    )
  `);
  
  // 兼容旧数据库：增加nickname字段（如果不存在）
  try {
    db.run(`ALTER TABLE orders ADD COLUMN nickname TEXT`);
    console.log('已为orders表增加nickname字段');
  } catch (e) {
    // 字段已存在，忽略
  }
  // 宝石充值订单到账的宝石（下单时按兑换比例算好，支付回调时按此发放）
  try {
    db.run(`ALTER TABLE orders ADD COLUMN fortuneAmount INTEGER DEFAULT 0`);
    console.log('已为orders表增加fortuneAmount字段');
  } catch (e) {
    // 字段已存在，忽略
  }

  // 菩提树养成记录
  db.run(`
    CREATE TABLE IF NOT EXISTS bodhi_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      rewardId INTEGER,
      rewardName TEXT,
      rewardImage TEXT,
      status TEXT DEFAULT 'growing',
      totalWater INTEGER DEFAULT 0,
      startDate TEXT,
      endDate TEXT,
      receiverName TEXT,
      receiverPhone TEXT,
      receiverRegion TEXT,
      receiverAddress TEXT,
      expressCompany TEXT,
      expressNo TEXT,
      createTime TEXT,
      updateTime TEXT
    )
  `);

  // 菩提树每日水量记录
  db.run(`
    CREATE TABLE IF NOT EXISTS bodhi_daily (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      date TEXT,
      water INTEGER DEFAULT 0,
      waterCount INTEGER DEFAULT 0,
      UNIQUE(userId, date)
    )
  `);

  // 莲池养成记录
  db.run(`
    CREATE TABLE IF NOT EXISTS lotus_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      totalDew INTEGER DEFAULT 0,
      status TEXT DEFAULT 'growing',
      startDate TEXT,
      endDate TEXT,
      rewardTime TEXT,
      createTime TEXT,
      updateTime TEXT
    )
  `);

  // 莲池每日仙露与任务记录
  db.run(`
    CREATE TABLE IF NOT EXISTS lotus_daily (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      date TEXT,
      dew INTEGER DEFAULT 0,
      waterCount INTEGER DEFAULT 0,
      signDone INTEGER DEFAULT 0,
      worshipCount INTEGER DEFAULT 0,
      oilCount INTEGER DEFAULT 0,
      bookDone INTEGER DEFAULT 0,
      sleepDone INTEGER DEFAULT 0,
      monumentDone INTEGER DEFAULT 0,
      releaseCount INTEGER DEFAULT 0,
      UNIQUE(userId, date)
    )
  `);
  // 兼容旧库：莲池每日记录新增“释归次数”列
  try { db.run("ALTER TABLE lotus_daily ADD COLUMN releaseCount INTEGER DEFAULT 0"); } catch (e) {}

  // 放生记录
  db.run(`
    CREATE TABLE IF NOT EXISTS release_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      date TEXT,
      count INTEGER DEFAULT 0,
      totalCount INTEGER DEFAULT 0,
      UNIQUE(userId, date)
    )
  `);

  // 纪念日
  db.run(`
    CREATE TABLE IF NOT EXISTS anniversaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      title TEXT,
      content TEXT,
      calendarType TEXT DEFAULT 'solar',
      remindTime TEXT,
      cycle TEXT DEFAULT 'once',
      status TEXT DEFAULT 'pending',
      notified INTEGER DEFAULT 0,
      subscribed INTEGER DEFAULT 0,
      createTime TEXT,
      updateTime TEXT
    )
  `);
  // 兼容旧数据库：添加 subscribed 字段
  try { db.run("ALTER TABLE anniversaries ADD COLUMN subscribed INTEGER DEFAULT 0"); } catch (e) {}

  // 私语（心事：未释通 active / 已释通 resolved）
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
  // 私语补充字段：心情标签 mood（happy / sad / calm）、心得 insight
  try { db.run("ALTER TABLE siyu ADD COLUMN mood TEXT"); } catch (e) {}
  try { db.run("ALTER TABLE siyu ADD COLUMN insight TEXT"); } catch (e) {}

  // 老照片修复记录：用于按自然日（北京时间）统计已用掉的免费次数；修复失败不写入
  db.run(`
    CREATE TABLE IF NOT EXISTS restore_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      url TEXT,
      resultUrl TEXT,
      source TEXT DEFAULT 'home',
      costType TEXT DEFAULT 'free',
      createTime TEXT
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_restore_records_user_time ON restore_records(userId, createTime)`);
  // 修复方式（both / restore / color）：功能上线前的旧记录该列为空
  try { db.run("ALTER TABLE restore_records ADD COLUMN mode TEXT"); } catch (e) {}
  // 用户在修复历史中删除的记录只做标记、不物理删除：免费次数按当天的记录数统计，物理删除会让免费次数被重复使用
  try { db.run("ALTER TABLE restore_records ADD COLUMN deleted INTEGER DEFAULT 0"); } catch (e) {}

  // 免费额度用完后，用宝石兑换的修复额度：每条记录代表兑换了 1 次修复机会
  db.run(`
    CREATE TABLE IF NOT EXISTS restore_exchanges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      createTime TEXT
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_restore_exchanges_user_time ON restore_exchanges(userId, createTime)`);

  // 宝石任务发放记录：每发放一次写一条；今日次数按 date 统计，累计任务宝石为 reward 之和
  db.run(`
    CREATE TABLE IF NOT EXISTS fortune_task_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      date TEXT,
      taskKey TEXT,
      reward INTEGER DEFAULT 0,
      createTime TEXT
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_fortune_task_records_user_date ON fortune_task_records(userId, date)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_fortune_task_records_user_key ON fortune_task_records(userId, taskKey)`);

  // 宝石收支明细：type 为 income（收入）或 expense（支出），name 为明细名称
  // refType / refId 对应来源记录（任务发放、修复额度兑换），同一条来源记录只写一条明细
  db.run(`
    CREATE TABLE IF NOT EXISTS fortune_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      type TEXT,
      name TEXT,
      amount INTEGER DEFAULT 0,
      refType TEXT,
      refId INTEGER,
      createTime TEXT
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_fortune_records_user_type_time ON fortune_records(userId, type, createTime)`);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_fortune_records_ref ON fortune_records(userId, refType, refId)`);

  // 木鱼皮肤：用户已兑换（含免费领取）的皮肤，兑换后永久有效
  db.run(`
    CREATE TABLE IF NOT EXISTS user_muyu_skins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      skinId INTEGER,
      createTime TEXT
    )
  `);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_user_muyu_skins ON user_muyu_skins(userId, skinId)`);

  // 页面访问记录：同一用户同一页面每天只记一条，用于后台统计各页面的累计 / 今日访问人数
  db.run(`
    CREATE TABLE IF NOT EXISTS page_visits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER,
      page TEXT,
      date TEXT,
      createTime TEXT,
      UNIQUE(userId, page, date)
    )
  `);

  // 签到排行榜快照：每天北京时间 0 点按「连续签到天数」重建一次，小程序端一天只拉一次
  db.run(`
    CREATE TABLE IF NOT EXISTS sign_ranking (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT,
      rank INTEGER,
      userId INTEGER,
      nickname TEXT,
      avatar TEXT,
      days INTEGER,
      createTime TEXT
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_sign_ranking_date ON sign_ranking(date)');
}

// 插入默认数据
function insertDefaultData() {
  const now = new Date().toISOString();
  
  // 默认管理员
  db.run(`
    INSERT INTO admins (username, password, nickname, createTime)
    VALUES (?, ?, ?, ?)
  `, ['admin', 'admin123', '超级管理员', now]);
  
  // 默认用户（管理员）
  db.run(`
    INSERT INTO users (openid, nickname, avatar, isVip, vipExpireTime, createTime, isAdmin)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `, ['admin_openid', '管理员', 'https://picsum.photos/id/64/200/200', 1, null, now, 1]);
  
  // 首页配置
  const homeConfig = {
    banners: [
      { id: 1, image: 'https://picsum.photos/id/1039/750/300', sort: 1, link: '' },
      { id: 2, image: 'https://picsum.photos/id/1042/750/300', sort: 2, link: '' },
      { id: 3, image: 'https://picsum.photos/id/1025/750/300', sort: 3, link: '' }
    ],
    signBanner: 'https://picsum.photos/id/1060/750/120',
    entries: {
      chanlin: { image: 'https://picsum.photos/id/1000/300/200', name: '禅林' },
      monument: { image: 'https://picsum.photos/id/1001/300/200', name: '丰碑' }
    },
    functions: [
      { id: 1, icon: 'https://picsum.photos/id/1025/100/100', name: '古籍', path: '/pages/book/category' },
      { id: 2, icon: 'https://picsum.photos/id/1027/100/100', name: '音乐', path: '/pages/music/list' },
      { id: 3, icon: 'https://picsum.photos/id/1035/100/100', name: '福德', path: '/pages/fude/index' },
      { id: 4, icon: 'https://picsum.photos/id/1063/100/100', name: '佛历', path: '/pages/calendar/index' },
      { id: 5, icon: 'https://picsum.photos/id/1062/100/100', name: '冥想', path: '/pages/meditation/index' },
      { id: 6, icon: 'https://picsum.photos/id/1064/100/100', name: '菩提树', path: '/pages/bodhi/index' },
      { id: 7, icon: 'https://picsum.photos/id/1065/100/100', name: '莲池', path: '/pages/lotus/index' },
      { id: 8, icon: 'https://picsum.photos/id/1066/100/100', name: '放生', path: '/pages/release/index' },
      { id: 9, icon: 'https://picsum.photos/id/1067/100/100', name: '纪念日', path: '/pages/anniversary/index' }
    ]
  };
  db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, ['homeConfig', JSON.stringify(homeConfig)]);
  
  // 禅林配置
  const chanlinConfig = {
    banner: {
      image: 'https://picsum.photos/id/1039/750/200',
      link: ''
    },
    defaultLampImage: 'https://picsum.photos/id/1002/80/80',
    luckyNumberBg: 'https://picsum.photos/id/1048/600/800',
    fukaBackgrounds: [
      'https://picsum.photos/id/1040/600/800',
      'https://picsum.photos/id/1041/600/800',
      'https://picsum.photos/id/1042/600/800'
    ],
    fukaBlessings: [
      { content: '心诚则灵，万事顺遂', from: '禅林' },
      { content: '平安喜乐，福寿绵长', from: '禅林' },
      { content: '消灾免难，吉祥如意', from: '禅林' }
    ]
  };
  db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, ['chanlinConfig', JSON.stringify(chanlinConfig)]);
  
  // 福卡配置
  const fukaConfig = {
    backgrounds: [
      'https://picsum.photos/id/1039/600/900',
      'https://picsum.photos/id/1042/600/900',
      'https://picsum.photos/id/1048/600/900'
    ],
    blessings: [
      { title: '心想事成', content: '愿你所求皆如愿，所行皆坦途，多喜乐，长安宁。' },
      { title: '平安喜乐', content: '愿你平安顺遂，喜乐无忧，岁月静好，万事胜意。' },
      { title: '身体健康', content: '愿你身体康健，无病无灾，精力充沛，福寿绵长。' }
    ],
    luckyNumberBg: 'https://picsum.photos/id/1059/600/900'
  };
  db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, ['fukaConfig', JSON.stringify(fukaConfig)]);
  
  // 系统配置
  const systemConfig = {
    memberPrice: 0.01,
    contentSecurityCheck: false,
    userAgreement: '用户协议内容...',
    privacyPolicy: '隐私政策内容...',
    memberDesc: '开通会员即可解锁全部佛像、无限纪念卡、福德工具、祈福、献花忆亲等全部功能。'
  };
  db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, ['systemConfig', JSON.stringify(systemConfig)]);
  
  // 默认神佛
  const buddhas = [
    { name: '观世音菩萨', image: 'https://picsum.photos/id/1025/400/500', lampImage: 'https://picsum.photos/id/1015/100/100', sort: 1, isFree: 1, eggEnabled: 0, status: 1 },
    { name: '释迦牟尼佛', image: 'https://picsum.photos/id/1027/400/500', lampImage: 'https://picsum.photos/id/1015/100/100', sort: 2, isFree: 1, eggEnabled: 1, eggType: 'week', eggCycle: 1, eggDate: '1', eggContentType: 'fuka', status: 1 },
    { name: '地藏王菩萨', image: 'https://picsum.photos/id/1035/400/500', lampImage: 'https://picsum.photos/id/1015/100/100', sort: 3, isFree: 0, eggEnabled: 0, status: 1 },
    { name: '文殊菩萨', image: 'https://picsum.photos/id/1043/400/500', lampImage: 'https://picsum.photos/id/1015/100/100', sort: 4, isFree: 0, eggEnabled: 0, status: 1 },
    { name: '普贤菩萨', image: 'https://picsum.photos/id/1050/400/500', lampImage: 'https://picsum.photos/id/1015/100/100', sort: 5, isFree: 0, eggEnabled: 0, status: 1 },
    { name: '弥勒佛', image: 'https://picsum.photos/id/1062/400/500', lampImage: 'https://picsum.photos/id/1015/100/100', sort: 6, isFree: 0, eggEnabled: 0, status: 1 }
  ];
  
  buddhas.forEach(b => {
    db.run(`
      INSERT INTO buddhas (name, image, lampImage, sort, isFree, eggEnabled, eggType, eggCycle, eggDate, eggContentType, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [b.name, b.image, b.lampImage, b.sort, b.isFree, b.eggEnabled, b.eggType || null, b.eggCycle || null, b.eggDate || null, b.eggContentType || null, b.status]);
  });
  
  // 默认每日推荐
  const recommends = [
    { title: '静心的力量', subtitle: '学会与自己相处', image: 'https://picsum.photos/id/1048/300/200', content: '', link: '', onlineTime: now, offlineTime: null, status: 1, sort: 1 },
    { title: '禅修入门', subtitle: '初学者的冥想指南', image: 'https://picsum.photos/id/1059/300/200', content: '', link: '', onlineTime: now, offlineTime: null, status: 1, sort: 2 },
    { title: '佛经智慧', subtitle: '金刚经解读', image: 'https://picsum.photos/id/1074/300/200', content: '', link: '', onlineTime: now, offlineTime: null, status: 1, sort: 3 }
  ];
  
  recommends.forEach(r => {
    db.run(`
      INSERT INTO daily_recommend (title, subtitle, image, content, link, onlineTime, offlineTime, status, sort)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [r.title, r.subtitle, r.image, r.content || '', r.link || '', r.onlineTime, r.offlineTime, r.status, r.sort]);
  });
  
  // 默认经书
  const books = [
    { title: '金刚经', cover: 'https://picsum.photos/id/1076/200/280', author: '鸠摩罗什 译', pdfUrl: '', description: '佛教经典，全称《金刚般若波罗蜜经》', content: '金刚经全文内容...', status: 1, createTime: now },
    { title: '心经', cover: 'https://picsum.photos/id/1080/200/280', author: '玄奘 译', pdfUrl: '', description: '佛教经典，全称《般若波罗蜜多心经》', content: '心经全文内容...', status: 1, createTime: now }
  ];
  
  books.forEach(b => {
    db.run(`
      INSERT INTO books (title, cover, author, pdfUrl, description, content, status, createTime)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, [b.title, b.cover, b.author, b.pdfUrl, b.description, b.content, b.status, b.createTime]);
  });
  
  // 默认音乐
  const musics = [
    { title: '禅乐静心', cover: 'https://picsum.photos/id/1082/200/200', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3', artist: '佛乐', duration: '3:45', status: 1, createTime: now },
    { title: '清心冥想', cover: 'https://picsum.photos/id/1083/200/200', url: 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-2.mp3', artist: '禅乐', duration: '4:20', status: 1, createTime: now }
  ];
  
  musics.forEach(m => {
    db.run(`
      INSERT INTO musics (title, cover, url, artist, duration, status, createTime)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [m.title, m.cover, m.url, m.artist, m.duration, m.status, m.createTime]);
  });

  // 菩提树配置
  const bodhiConfig = {
    stages: [100, 300, 600, 1000, 1500],
    waterPerTime: 20,
    dailyWaterLimit: 33,
    rewards: [
      { id: 1, name: '菩提手串', image: 'https://picsum.photos/id/1025/200/200', stock: 100, enabled: 1 },
      { id: 2, name: '禅意香囊', image: 'https://picsum.photos/id/1060/200/200', stock: 50, enabled: 1 }
    ]
  };
  db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, ['bodhiConfig', JSON.stringify(bodhiConfig)]);

  // 莲池配置
  const lotusConfig = {
    stages: [100, 300, 600, 1000, 1500],
    dewPerTime: 5,
    dailyWaterLimit: 30
  };
  db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, ['lotusConfig', JSON.stringify(lotusConfig)]);

  // 放生配置
  const releaseConfig = {
    dailyLimit: 9,
    animals: [
      { id: 1, name: '鲤鱼', emoji: '🐟' },
      { id: 2, name: '金鱼', emoji: '🐠' },
      { id: 3, name: '乌龟', emoji: '🐢' },
      { id: 4, name: '热带鱼', emoji: '🐡' },
      { id: 5, name: '海豚', emoji: '🐬' },
      { id: 6, name: '螃蟹', emoji: '🦀' }
    ]
  };
  db.run(`INSERT INTO config (key, value) VALUES (?, ?)`, ['releaseConfig', JSON.stringify(releaseConfig)]);
}

// 保存到文件
function saveToFile() {
  if (!db) return;
  try {
    const data = db.export();
    const buffer = Buffer.from(data);
    fs.writeFileSync(dbPath, buffer);
  } catch (error) {
    console.error('保存数据库失败:', error.message);
  }
}

// 查询多条
function query(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const result = [];
  while (stmt.step()) {
    result.push(stmt.getAsObject());
  }
  stmt.free();
  return result;
}

// 查询单条
function get(sql, params = []) {
  const result = query(sql, params);
  return result.length > 0 ? result[0] : null;
}

// 执行SQL（增删改）
function run(sql, params = []) {
  db.run(sql, params);
  // 注意：必须在 saveToFile()（内部 db.export()）之前读取，
  // export 会把 last_insert_rowid/getRowsModified 清零
  const changes = db.getRowsModified();
  const lastInsertRowid = db.exec('SELECT last_insert_rowid() as id')[0]?.values[0][0];
  saveToFile();
  return { changes, lastInsertRowid };
}

// 获取配置
function getConfig(key) {
  const result = get('SELECT value FROM config WHERE key = ?', [key]);
  return result ? JSON.parse(result.value) : null;
}

// 保存配置
function setConfig(key, value) {
  const existing = getConfig(key);
  if (existing) {
    run('UPDATE config SET value = ? WHERE key = ?', [JSON.stringify(value), key]);
  } else {
    run('INSERT INTO config (key, value) VALUES (?, ?)', [key, JSON.stringify(value)]);
  }
}

// 关闭数据库
function close() {
  if (db) {
    saveToFile();
    db.close();
    db = null;
  }
}

module.exports = {
  initDB,
  query,
  get,
  run,
  getConfig,
  setConfig,
  saveToFile,
  close
};
