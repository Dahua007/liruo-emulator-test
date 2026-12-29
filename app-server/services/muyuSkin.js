// 云堂「双人共敲」：木鱼皮肤配置与用户皮肤逻辑
// 皮肤列表保存在 config.muyuSkins：[{ id, name, image, price, isDefault }]
//   - 默认皮肤（isDefault）免费，所有人都有；其余皮肤用宝石兑换，兑换后永久有效（user_muyu_skins）
//   - 用户当前使用的皮肤记录在 users.muyuSkinId（空 / 0 = 默认皮肤）
const { get, query, run, getConfig, setConfig } = require('../config/db');
const fortuneLedger = require('./fortuneLedger');

const DUO_DEFAULTS = { backgroundImage: '', inviteText: '邀请好友', title: '邀好友一起敲木鱼', subtitle: '放松心情，解压有趣' };

function normalizeDuoConfig(raw) {
  const c = raw || {};
  const text = (v, fallback) => (typeof v === 'string' && v.trim() ? v.trim() : fallback);
  const url = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
  return {
    backgroundImage: url(c.backgroundImage),
    inviteText: text(c.inviteText, DUO_DEFAULTS.inviteText),
    title: text(c.title, DUO_DEFAULTS.title),
    subtitle: text(c.subtitle, DUO_DEFAULTS.subtitle)
  };
}

// 规范化皮肤列表：id 唯一、名称必填、价格为非负整数、有且只有一个默认皮肤（默认皮肤价格固定为 0）
function normalizeSkins(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const used = new Set();
  let nextId = 1;
  list.forEach((s) => {
    const name = typeof s.name === 'string' ? s.name.trim() : '';
    if (!name) return;
    let id = Math.floor(Number(s.id));
    if (!Number.isFinite(id) || id <= 0 || used.has(id)) {
      while (used.has(nextId)) nextId++;
      id = nextId;
    }
    used.add(id);
    const isDefault = !!s.isDefault;
    out.push({
      id,
      name,
      image: typeof s.image === 'string' ? s.image.trim() : '',
      price: isDefault ? 0 : Math.max(0, Math.floor(Number(s.price) || 0)),
      isDefault
    });
  });
  // 只保留第一个默认皮肤，其余取消默认
  let hasDefault = false;
  out.forEach((s) => {
    if (s.isDefault && !hasDefault) {
      hasDefault = true;
      s.price = 0;
    } else {
      s.isDefault = false;
    }
  });
  if (!hasDefault && out.length) {
    out[0].isDefault = true;
    out[0].price = 0;
  }
  return out;
}

function getSkins() {
  return normalizeSkins(getConfig('muyuSkins'));
}

function defaultSkin() {
  return getSkins().find((s) => s.isDefault) || null;
}

function ownedIds(userId) {
  if (!userId) return new Set();
  const rows = query('SELECT skinId FROM user_muyu_skins WHERE userId = ?', [userId]);
  return new Set(rows.map((r) => Number(r.skinId)));
}

// 用户当前使用的皮肤 id（0 = 默认皮肤）
function currentSkinId(userId) {
  if (!userId) return 0;
  const u = get('SELECT muyuSkinId FROM users WHERE id = ?', [userId]);
  const id = Number(u && u.muyuSkinId) || 0;
  if (id <= 0) return 0;
  // 皮肤已被后台删除时回落到默认皮肤
  if (!getSkins().some((s) => s.id === id)) return 0;
  return id;
}

function setCurrentSkinId(userId, skinId) {
  run('UPDATE users SET muyuSkinId = ? WHERE id = ?', [skinId ? Number(skinId) : null, userId]);
}

// 面向小程序的皮肤列表：带「是否已拥有」与「是否正在使用」
function listForUser(userId) {
  const owned = ownedIds(userId);
  const currentId = currentSkinId(userId);
  return getSkins().map((s) => ({
    id: s.id,
    name: s.name,
    image: s.image,
    price: s.price,
    isDefault: s.isDefault,
    owned: s.isDefault || owned.has(s.id),
    selected: s.isDefault ? currentId === 0 : currentId === s.id
  }));
}

// 兑换（或免费领取）皮肤：已拥有直接返回；需宝石时扣宝石并登记，兑换后永久有效
function redeem(userId, skinId) {
  const skin = getSkins().find((s) => s.id === Number(skinId));
  if (!skin) return { code: 404, message: '皮肤不存在' };
  const owned = ownedIds(userId);
  if (skin.isDefault || owned.has(skin.id)) {
    setCurrentSkinId(userId, skin.isDefault ? 0 : skin.id);
    return { code: 200, data: { skinId: skin.id, balance: fortuneLedger.balance(userId), alreadyOwned: true } };
  }
  const cost = skin.price;
  if (cost > 0 && fortuneLedger.balance(userId) < cost) {
    return { code: 403, message: `宝石不足，还差 ${cost - fortuneLedger.balance(userId)} 宝石`, balance: fortuneLedger.balance(userId) };
  }
  if (cost > 0) {
    const ok = fortuneLedger.record(userId, 'expense', `木鱼皮肤·${skin.name}`, cost, 'muyuSkin', skin.id);
    if (!ok) return { code: 403, message: '宝石不足', balance: fortuneLedger.balance(userId) };
  }
  run('INSERT OR IGNORE INTO user_muyu_skins (userId, skinId, createTime) VALUES (?, ?, ?)', [userId, skin.id, new Date().toISOString()]);
  setCurrentSkinId(userId, skin.id);
  return { code: 200, data: { skinId: skin.id, balance: fortuneLedger.balance(userId), alreadyOwned: false } };
}

module.exports = { DUO_DEFAULTS, normalizeDuoConfig, normalizeSkins, getSkins, defaultSkin, ownedIds, currentSkinId, setCurrentSkinId, listForUser, redeem };
