'use strict';
/**
 * 东京 App 服务配置同步：单向拉国内公开接口，写入东京本地 DB。
 * 设计见 release/东京配置同步设计.md。国内是唯一后台，东京只拉不回写。
 *
 * 用法（在 server 目录）：
 *   node scripts/sync-config.js           # 拉取并写库（有变化才落盘）
 *   node scripts/sync-config.js --check   # 只比对不写库：有变化退出码 10，无变化 0
 * 环境变量：
 *   DB_PATH        数据库文件（默认 ../chanlin.db）
 *   SYNC_BASE_URL  国内接口基址（默认 https://api.linshan.xyz）
 *
 * 退出码：0 = 无变化 / 拉取失败保留旧配置；10 = 有变化（apply 时已写盘，
 *         需重启服务才生效）；1 = 致命错误（DB 不存在/损坏等，未写盘）。
 *
 * 重要：本服务是 sql.js 内存库 + 定时落盘（config/db.js 每 30 秒 saveToFile，
 * 且每次 run() 都落盘）。服务运行中直接改 chanlin.db 文件会被进程内旧数据
 * 覆盖，且新配置不会被读到。因此 cron 必须走 scripts/sync-config-cron.sh：
 * 先 --check，无变化什么都不做；有变化才 pm2 stop → 本脚本写盘 → pm2 start。
 * 手动跑本脚本前同样请先停服（或用 cron 包装脚本跑一次）。
 *
 * 同步范围与字段映射（以国内公开接口实际返回为准，2026-12-29 核对）：
 *   GET /api/config/home        -> config.homeConfig（覆盖 banners/activityBanners/
 *                                  signBanner/entries/cardBgs/tools/functions/
 *                                  fortuneRate；restoreFortuneCost/fukaDropDates
 *                                  等公开接口没有的字段保留本地值；signText 见
 *                                  /api/config/app，旧版国内无该字段时用本接口
 *                                  signLine 兜底合成，见 applyHome 注释）
 *   GET /api/config/app         -> buddhas 全量替换（保留 id；egg 彩蛋字段公开
 *                                  接口不下发，保留本地同 id 的值）
 *                                  + config.chanlinConfig（横幅/标签/背景/供灯图/
 *                                  添油·点烛·献花选项/纪念背景·蜡烛·鲜花三图/
 *                                  同修人数范围；luckyNumberBg/fukaBackgrounds/
 *                                  fukaBlessings/flowerHours 保留本地值）
 *                                  + homeConfig.incenseImage（香炉图）
 *                                  + homeConfig.signText（签到每日一语完整配置
 *                                  lines/startDate/updatedAt；字段缺失=国内旧版，
 *                                  保留本地值并走 signLine 兜底；字段为 null=
 *                                  国内已删除，同步清空本地）
 *                                  + config.releaseConfig（释归生灵 dailyLimit+
 *                                  animals；字段缺失/不合法保留本地值）
 *   GET /api/config/system      -> config.systemConfig（协议/会员说明/会员等级；
 *                                  xpayProductId 公开接口不下发，保留本地同 id 值）
 *   GET /api/fortune/recharge   -> homeConfig.fortuneRate（宝石汇率；档位在代码里固定）
 *   GET /api/content/recommends -> daily_recommend 全量替换（保留 id；仅当前已上线
 *                                  的最多 12 条，未上线/已下线的不在公开接口里）
 *   GET /api/meditation/sounds  -> config.meditationSoundConfig（安寝音频实际存
 *                                  config 表而非独立表，见 services/meditationSounds.js；
 *                                  只同步启用中的音效，file 字段保留本地同 id 值）
 *
 * 失败处理：每个接口独立校验（HTTP 200 + code=200 + 结构合法），失败只跳过
 * 该部分、保留旧配置并记日志，其余部分照常同步；全部失败则不写盘。
 * buddhas / 安寝分组返回空数组视为异常（拒绝清空）；每日推荐返回空数组
 * 视为全部下线，照常全量替换。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const initSqlJs = require('sql.js');

const BASE_URL = (process.env.SYNC_BASE_URL || 'https://api.linshan.xyz').replace(/\/+$/, '');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '../chanlin.db');
const CHECK_ONLY = process.argv.includes('--check');
const TIMEOUT_MS = Number(process.env.SYNC_TIMEOUT_MS) || 15000;
const CONFIG_KEYS = ['homeConfig', 'chanlinConfig', 'systemConfig', 'meditationSoundConfig', 'releaseConfig'];

function log(msg) {
  const t = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  console.log(`[${t}] [sync-config] ${msg}`);
}

// ---------- 拉取 ----------
function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'liruo-tokyo-sync/1.0', Accept: 'application/json' } }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > 5 * 1024 * 1024) { req.destroy(new Error('响应过大')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(new Error(`JSON 解析失败: ${e.message}`)); }
      });
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`超时 ${TIMEOUT_MS}ms`)));
    req.on('error', reject);
  });
}

async function fetchSection(name, apiPath) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const body = await fetchJson(BASE_URL + apiPath);
      if (!body || body.code !== 200) throw new Error(`code=${body && body.code}`);
      if (body.data === undefined || body.data === null) throw new Error('data 为空');
      return body.data;
    } catch (e) {
      lastErr = e;
      if (attempt === 1) await new Promise((r) => setTimeout(r, 2000));
    }
  }
  log(`✗ ${name} 拉取失败（${apiPath}）: ${lastErr.message}，保留旧配置`);
  return null;
}

// ---------- DB 辅助 ----------
function queryAll(db, sql, params) {
  const stmt = db.prepare(sql);
  try {
    if (params) stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally { stmt.free(); }
}
function tableColumns(db, table) {
  const r = db.exec(`PRAGMA table_info(${table})`);
  return r.length ? r[0].values.map((row) => row[1]) : [];
}
function getConfig(db, key) {
  const rows = queryAll(db, 'SELECT value FROM config WHERE key = ?', [key]);
  if (!rows.length) return null;
  try { return JSON.parse(rows[0].value); } catch (e) { return null; }
}
function setConfig(db, key, value) {
  db.run('INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, JSON.stringify(value)]);
}
// 变化检测快照：只看本次同步涉及的表/键
function snapshot(db) {
  const cfg = {};
  for (const k of CONFIG_KEYS) {
    const rows = queryAll(db, 'SELECT value FROM config WHERE key = ?', [k]);
    cfg[k] = rows.length ? rows[0].value : null;
  }
  return JSON.stringify({
    cfg,
    buddhas: queryAll(db, 'SELECT * FROM buddhas ORDER BY id ASC'),
    recommends: queryAll(db, 'SELECT * FROM daily_recommend ORDER BY id ASC')
  });
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');
const num = (v, dflt) => { const n = Number(v); return Number.isFinite(n) ? n : dflt; };

// ---------- 各部分映射（返回 true=已应用，false=结构不合法跳过） ----------
// 北京时间今日日期 YYYY-MM-DD（与 services/signText.dateStr 同口径）
function beijingToday() {
  const d = new Date(Date.now() + 8 * 60 * 60 * 1000);
  const pad = (n) => (n < 10 ? '0' + n : String(n));
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// 校验/清洗 signText 完整配置；不合法返回 null（调用方保留本地旧值）
function sanitizeSignText(v) {
  if (!isObj(v) || !Array.isArray(v.lines) || !v.lines.length || v.lines.length > 5000) return null;
  if (v.lines.some((l) => typeof l !== 'string' || !l.trim() || l.length > 500)) return null;
  return {
    lines: v.lines.slice(),
    startDate: DATE_RE.test(str(v.startDate)) ? v.startDate : '',
    updatedAt: str(v.updatedAt)
  };
}
// 本地 signText 今日应展示的文案（复刻 services/signText.meta 的取行规则，
// 避免同步脚本依赖服务代码版本）；无有效配置返回 null
function signTextTodayText(signText) {
  const clean = sanitizeSignText(signText);
  if (!clean) return null;
  const count = clean.lines.length;
  let index = 0;
  if (clean.startDate) {
    const days = Math.floor((Date.parse(beijingToday() + 'T00:00:00Z') -
      Date.parse(clean.startDate + 'T00:00:00Z')) / 86400000);
    index = ((days % count) + count) % count;
  }
  return clean.lines[index];
}
// 校验/清洗 releaseConfig；不合法返回 null（调用方保留本地旧值）
function sanitizeReleaseConfig(v) {
  if (!isObj(v) || !Array.isArray(v.animals) || v.animals.length > 200) return null;
  const dailyLimit = Math.floor(num(v.dailyLimit, 0));
  if (dailyLimit < 1 || dailyLimit > 10000) return null;
  const animals = [];
  for (const a of v.animals) {
    if (!a || a.id === undefined || a.id === null || a.id === '' || !str(a.name)) return null;
    animals.push({
      id: a.id,
      name: str(a.name).slice(0, 50),
      emoji: str(a.emoji).slice(0, 20),
      image: str(a.image).slice(0, 500)
    });
  }
  return { dailyLimit, animals };
}

function applyHome(db, data, ctx) {
  if (!isObj(data) || !Array.isArray(data.banners) || !Array.isArray(data.functions)) return false;
  const cfg = getConfig(db, 'homeConfig') || {};
  cfg.banners = data.banners;
  cfg.activityBanners = Array.isArray(data.activityBanners) ? data.activityBanners : [];
  cfg.signBanner = str(data.signBanner);
  cfg.entries = isObj(data.entries) ? data.entries : (cfg.entries || {});
  cfg.cardBgs = isObj(data.cardBgs) ? data.cardBgs : (cfg.cardBgs || { fude: '', siyu: '', restore: '' });
  cfg.tools = Array.isArray(data.tools) ? data.tools.slice(0, 3) : [];
  cfg.functions = data.functions;
  if (num(data.fortuneRate, 0) > 0) cfg.fortuneRate = num(data.fortuneRate, cfg.fortuneRate);
  // restoreFortuneCost / fukaDropDates 公开接口没有，cfg 里原有的值原样保留
  //（incenseImage / signText 由 /config/app 部分更新）。
  //
  // signText 兜底合成：国内旧版 /config/app 无 signText 字段（或该接口本轮
  // 拉取失败）时，完整 lines 拿不到，但 /config/home 的 signLine 带今日文案。
  // 合成方式：lines 填满 count 个槽位、每槽都是今日文案，startDate 沿用
  // signLine.startDate——这样东京 /config/home 的 signLine 的
  // count/dayIndex/text/startDate 今天与国内完全一致；带 synthesized 标记，
  // 国内新版字段一到即被完整配置覆盖。局限：只有今日文案是真的，其余槽位
  // 是占位；靠每 10 分钟同步在跨天后刷新，若同步中断多日，文案会停留在
  // 最后一次合成的那句（dayIndex 照常推进、text 不变）。
  // 本地已有完整（非合成）signText 且今日文案与国内一致时不覆盖，避免把
  // 真配置降级成合成配置；不一致说明国内已换文件，今日文案优先，改合成。
  const appHasSignTextField = !!(ctx && isObj(ctx.app) && 'signText' in ctx.app);
  const signLine = isObj(data.signLine) ? data.signLine : null;
  if (!appHasSignTextField && signLine && str(signLine.text).trim() && str(signLine.text).length <= 500) {
    const local = cfg.signText;
    const localIsReal = isObj(local) && !local.synthesized && !!sanitizeSignText(local);
    if (!(localIsReal && signTextTodayText(local) === signLine.text)) {
      const count = Math.floor(num(signLine.count, 0));
      const validCount = count >= 1 && count <= 5000;
      const synthesized = {
        lines: Array(validCount ? count : 1).fill(signLine.text),
        startDate: DATE_RE.test(str(signLine.startDate)) ? signLine.startDate : beijingToday(),
        updatedAt: '',
        synthesized: true,
        synthesizedFrom: 'config/home signLine',
        synthesizedOn: beijingToday()
      };
      if (JSON.stringify(local) !== JSON.stringify(synthesized)) {
        cfg.signText = synthesized;
        log(`⚠ 国内 /config/app 无 signText 字段，已用 signLine 合成今日文案（count=${synthesized.lines.length}，局限见脚本注释）`);
      }
    }
  }
  setConfig(db, 'homeConfig', cfg);
  return true;
}

function stripOptions(list) {
  return (Array.isArray(list) ? list : []).map((o) => ({
    key: str(o && o.key),
    label: str(o && o.label),
    cost: Math.max(0, Math.floor(num(o && o.cost, 0))),
    free: num(o && o.cost, 0) === 0,
    vipOnly: !!(o && o.vipOnly),
    desc: str(o && o.desc)
  })).filter((o) => o.key);
}

function applyApp(db, data) {
  if (!isObj(data) || !Array.isArray(data.buddhas) || !data.buddhas.length) return false;
  const ids = data.buddhas.map((b) => Math.floor(num(b && b.id, 0)));
  if (ids.some((id) => id <= 0) || new Set(ids).size !== ids.length) return false;
  if (data.buddhas.some((b) => !str(b && b.name))) return false;

  // buddhas 全量替换：保留 id（标签/用户记录按 id 引用），egg 字段保留本地值
  const oldById = {};
  for (const r of queryAll(db, 'SELECT * FROM buddhas')) oldById[r.id] = r;
  const hasDescription = tableColumns(db, 'buddhas').includes('description');
  db.run('DELETE FROM buddhas');
  for (const b of data.buddhas) {
    const old = oldById[b.id] || {};
    const cols = ['id', 'name', 'image', 'cardImage', 'lampImage', 'incenseImage', 'sort', 'isFree',
      'eggEnabled', 'eggType', 'eggCycle', 'eggDate', 'eggContentType', 'status'];
    const vals = [b.id, str(b.name), str(b.image), str(b.cardImage), str(b.lampImage), str(b.incenseImage),
      Math.floor(num(b.sort, 0)), b.isFree ? 1 : 0,
      old.eggEnabled || 0, old.eggType || null, old.eggCycle || null, old.eggDate || null,
      old.eggContentType || null, 1];
    if (hasDescription) { cols.push('description'); vals.push(str(b.description)); }
    db.run(`INSERT INTO buddhas (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, vals);
  }

  // chanlinConfig：覆盖公开字段，保留 luckyNumberBg/fukaBackgrounds/fukaBlessings/flowerHours
  const cfg = getConfig(db, 'chanlinConfig') || {};
  if (isObj(data.chanlinBanner)) cfg.banner = { image: str(data.chanlinBanner.image), link: str(data.chanlinBanner.link) };
  cfg.tags = (Array.isArray(data.tags) ? data.tags : [])
    .filter((t) => t && str(t.id) && ids.includes(Math.floor(num(t.buddhaId, 0))))
    .map((t) => ({ id: str(t.id), buddhaId: Math.floor(num(t.buddhaId, 0)) }));
  cfg.buddhaBg = str(data.buddhaBg);
  cfg.defaultLampImage = str(data.defaultLampImage);
  if (isObj(data.oilSheet)) {
    cfg.oil = { title: str(data.oilSheet.title), subtitle: str(data.oilSheet.subtitle), options: stripOptions(data.oilSheet.options) };
  }
  if (isObj(data.candleSheet)) {
    cfg.candle = { title: str(data.candleSheet.title), subtitle: str(data.candleSheet.subtitle), options: stripOptions(data.candleSheet.options) };
  }
  cfg.flowers = (Array.isArray(data.flowers) ? data.flowers : []).slice(0, 4).map((f) => ({
    key: str(f && f.key), label: str(f && f.label), image: str(f && f.image),
    cost: Math.max(0, Math.floor(num(f && f.cost, 0))),
    free: num(f && f.cost, 0) === 0, vipOnly: !!(f && f.vipOnly), desc: str(f && f.desc)
  })).filter((f) => f.key);
  if (isObj(data.flowerSheet)) {
    cfg.flowerTitle = str(data.flowerSheet.title);
    cfg.flowerSubtitle = str(data.flowerSheet.subtitle);
  }
  cfg.monumentBg = str(data.monumentBg);
  cfg.monumentCandleImage = str(data.monumentCandleImage);
  if (isObj(data.online)) {
    // 同修人数范围可同步；salt 不下发，保留本地（影响序列本身，不影响范围）
    cfg.online = {
      min: Math.floor(num(data.online.min, 100)), max: Math.floor(num(data.online.max, 1000)),
      waveMin: Math.floor(num(data.online.waveMin, -20)), waveMax: Math.floor(num(data.online.waveMax, 100)),
      cap: Math.floor(num(data.online.cap, 1200)),
      salt: str(cfg.online && cfg.online.salt) || 'linshan'
    };
  }
  setConfig(db, 'chanlinConfig', cfg);

  // 香炉图（全佛像通用）存在 homeConfig.incenseImage
  if (typeof data.incenseImage === 'string') {
    const home = getConfig(db, 'homeConfig') || {};
    home.incenseImage = data.incenseImage;
    setConfig(db, 'homeConfig', home);
  }

  // 签到每日一语完整配置 -> homeConfig.signText
  // 字段缺失（国内旧版）：不动本地（applyHome 已用 signLine 兜底合成今日文案）
  // 字段为 null（国内已删除）：同步清空本地
  // 字段不合法：保留本地旧值并记日志，绝不因脏数据清空
  if ('signText' in data) {
    const home = getConfig(db, 'homeConfig') || {};
    if (data.signText === null) {
      if (home.signText) { delete home.signText; setConfig(db, 'homeConfig', home); log('✓ signText 国内已删除，本地已清空'); }
    } else {
      const clean = sanitizeSignText(data.signText);
      if (!clean) log('✗ signText 结构不合法，保留本地旧值');
      else if (JSON.stringify(home.signText) !== JSON.stringify(clean)) {
        home.signText = clean;
        setConfig(db, 'homeConfig', home);
        log(`✓ signText 已同步（${clean.lines.length} 行，startDate=${clean.startDate || '无'}）`);
      }
    }
  } else {
    log('⚠ 国内 /config/app 无 signText 字段（旧版未部署），保留本地/兜底合成值');
  }

  // 释归生灵配置 -> config.releaseConfig（/release/status 需登录，只能靠这里同步）
  // 字段缺失（国内旧版）/不合法：保留本地旧值；animals 为空数组视为国内已清空，照常同步
  if ('releaseConfig' in data) {
    const clean = sanitizeReleaseConfig(data.releaseConfig);
    if (!clean) log('✗ releaseConfig 结构不合法，保留本地旧值');
    else {
      if (!clean.animals.length) log('⚠ releaseConfig.animals 为空数组，按国内已清空同步');
      if (JSON.stringify(getConfig(db, 'releaseConfig')) !== JSON.stringify(clean)) {
        setConfig(db, 'releaseConfig', clean);
        log(`✓ releaseConfig 已同步（dailyLimit=${clean.dailyLimit}，animals=${clean.animals.length}）`);
      }
    }
  } else {
    log('⚠ 国内 /config/app 无 releaseConfig 字段（旧版未部署），保留本地旧值');
  }
  return true;
}

function applySystem(db, data) {
  if (!isObj(data) || !Array.isArray(data.memberLevels) || !data.memberLevels.length) return false;
  const periods = ['7d', '1m', '1y', 'forever'];
  if (data.memberLevels.some((l) => !l || num(l.price, 0) <= 0 || !periods.includes(l.period) || !str(l.name))) return false;
  const cfg = getConfig(db, 'systemConfig') || {};
  const oldLevels = {};
  for (const l of (Array.isArray(cfg.memberLevels) ? cfg.memberLevels : [])) if (l && l.id) oldLevels[l.id] = l;
  cfg.userAgreement = str(data.userAgreement);
  cfg.privacyPolicy = str(data.privacyPolicy);
  cfg.memberDesc = str(data.memberDesc);
  cfg.memberLevels = data.memberLevels.slice(0, 4).map((l, i) => ({
    id: str(l.id) || `lv${i + 1}`,
    name: str(l.name),
    price: Math.round(num(l.price, 0) * 100) / 100,
    period: l.period,
    // 虚拟支付道具 ID 公开接口不下发，保留本地同 id 的值
    xpayProductId: str(oldLevels[l.id] && oldLevels[l.id].xpayProductId)
  }));
  cfg.memberPrice = cfg.memberLevels[0].price;
  cfg.vipName = cfg.memberLevels[0].name;
  cfg.vipPeriod = cfg.memberLevels[0].period;
  setConfig(db, 'systemConfig', cfg);
  return true;
}

function applyRecharge(db, data) {
  if (!isObj(data) || num(data.rate, 0) <= 0) return false;
  const home = getConfig(db, 'homeConfig') || {};
  home.fortuneRate = Math.round(num(data.rate, 0) * 100) / 100;
  setConfig(db, 'homeConfig', home);
  return true;
}

function applyRecommends(db, data) {
  if (!Array.isArray(data)) return false;
  const ids = data.map((r) => Math.floor(num(r && r.id, 0)));
  if (ids.some((id) => id <= 0) || new Set(ids).size !== ids.length) return false;
  const cols = tableColumns(db, 'daily_recommend');
  db.run('DELETE FROM daily_recommend');
  for (const r of data) {
    const use = cols.filter((c) => r[c] !== undefined);
    db.run(`INSERT INTO daily_recommend (${use.join(', ')}) VALUES (${use.map(() => '?').join(', ')})`,
      use.map((c) => (r[c] === undefined ? null : r[c])));
  }
  if (!data.length) log('⚠ 每日推荐返回空数组，已按全部下线清空 daily_recommend');
  return true;
}

function applySounds(db, data) {
  if (!isObj(data) || !Array.isArray(data.groups) || !data.groups.length) return false;
  // file（原始文件名）公开接口不下发，保留本地同 id 的值
  const oldFile = {};
  const old = getConfig(db, 'meditationSoundConfig');
  for (const g of (old && Array.isArray(old.groups) ? old.groups : [])) {
    for (const s of (Array.isArray(g.sounds) ? g.sounds : [])) if (s && s.id) oldFile[s.id] = str(s.file);
  }
  const groups = [];
  for (const g of data.groups) {
    if (!g || !str(g.name) || !Array.isArray(g.sounds)) return false;
    const sounds = [];
    for (const s of g.sounds) {
      if (!s || !str(s.id) || !str(s.name) || !/^https?:\/\/\S+$/i.test(str(s.url))) return false;
      sounds.push({ id: str(s.id), name: str(s.name), url: str(s.url), free: !!s.free, enabled: true, file: oldFile[s.id] || '' });
    }
    groups.push({ key: str(g.key), name: str(g.name), sounds });
  }
  setConfig(db, 'meditationSoundConfig', { groups });
  return true;
}

// ---------- 主流程 ----------
async function main() {
  if (!fs.existsSync(DB_PATH)) {
    log(`✗ 数据库文件不存在: ${DB_PATH}，未同步`);
    process.exit(1);
  }
  // 防重叠锁（cron 每 10 分钟，单次拉取有超时上限；锁超过 5 分钟视为残留）
  const lockPath = DB_PATH + '.sync.lock';
  try {
    fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
  } catch (e) {
    let stale = false;
    try { stale = Date.now() - fs.statSync(lockPath).mtimeMs > 5 * 60 * 1000; } catch (e2) { /* 锁刚被释放 */ }
    if (!stale) { log('已有同步在运行，本次跳过'); process.exit(0); }
    try { fs.unlinkSync(lockPath); fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' }); }
    catch (e3) { log('已有同步在运行，本次跳过'); process.exit(0); }
  }

  let exitCode = 0;
  try {
    const sections = [
      ['首页配置', '/api/config/home', applyHome],
      ['禅林/纪念配置', '/api/config/app', applyApp],
      ['系统/会员配置', '/api/config/system', applySystem],
      ['宝石汇率', '/api/fortune/recharge', applyRecharge],
      ['每日推荐', '/api/content/recommends', applyRecommends],
      ['安寝音频', '/api/meditation/sounds', applySounds]
    ];
    const fetched = await Promise.all(sections.map(([name, p]) => fetchSection(name, p)));

    const SQL = await initSqlJs();
    const db = new SQL.Database(fs.readFileSync(DB_PATH));
    try {
      const before = snapshot(db);
      let ok = 0;
      db.run('BEGIN');
      try {
        // ctx 供 applyHome 判断 /config/app 是否带 signText 字段（决定是否兜底合成）
        const ctx = { home: fetched[0], app: fetched[1] };
        sections.forEach(([name, , apply], i) => {
          if (fetched[i] === null) return; // 拉取失败已记日志，保留旧配置
          if (apply(db, fetched[i], ctx)) { ok++; log(`✓ ${name} 已同步`); }
          else log(`✗ ${name} 返回结构不合法，保留旧配置`);
        });
        db.run('COMMIT');
      } catch (e) {
        try { db.run('ROLLBACK'); } catch (e2) { /* 忽略 */ }
        throw e;
      }
      const changed = snapshot(db) !== before;

      if (CHECK_ONLY) {
        log(`检查完成: 成功 ${ok}/${sections.length}，配置${changed ? '有变化（需停服写盘）' : '无变化'}`);
        exitCode = changed ? 10 : 0;
      } else if (!changed) {
        log(`同步完成: 成功 ${ok}/${sections.length}，配置无变化，未写盘`);
      } else {
        // 原子写盘：先备份一份，再写临时文件 rename 覆盖
        fs.copyFileSync(DB_PATH, DB_PATH + '.bak-sync');
        const tmpPath = DB_PATH + '.sync.tmp';
        const fd = fs.openSync(tmpPath, 'w');
        try { fs.writeSync(fd, Buffer.from(db.export())); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(tmpPath, DB_PATH);
        log(`同步完成: 成功 ${ok}/${sections.length}，配置有变化，已写盘（备份 ${path.basename(DB_PATH)}.bak-sync），重启服务后生效`);
        exitCode = 10;
      }
    } finally {
      db.close();
    }
  } catch (e) {
    log(`✗ 同步失败（未写盘，旧配置保留）: ${e.message}`);
    exitCode = 1;
  } finally {
    try { fs.unlinkSync(lockPath); } catch (e) { /* 忽略 */ }
  }
  // 注意：不能在上面的 try 里直接 process.exit，会跳过 finally 导致锁文件残留
  process.exit(exitCode);
}

main();
