// 云堂「双人共敲」小程序端接口：页面配置 / 木鱼皮肤列表 / 兑换与切换皮肤
const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth');
const { getConfig } = require('../config/db');
const muyuSkin = require('../services/muyuSkin');

// 云堂页配置：背景图（竖版）/ 邀请按钮文案 / 主标题 / 副标题；未登录也可访问
router.get('/config', (req, res) => {
  res.json({ code: 200, data: muyuSkin.normalizeDuoConfig(getConfig('duoConfig')) });
});

// 木鱼皮肤列表（含是否拥有 / 是否使用中）+ 当前使用的皮肤 + 现有宝石
router.get('/skins', auth, (req, res) => {
  const list = muyuSkin.listForUser(req.user.id);
  const currentId = muyuSkin.currentSkinId(req.user.id);
  const current = list.find((s) => (s.isDefault ? currentId === 0 : s.id === currentId)) || null;
  res.json({
    code: 200,
    data: { skins: list, currentSkinId: currentId, current, balance: require('../services/fortuneLedger').balance(req.user.id) }
  });
});

// 兑换皮肤（默认皮肤 / 已拥有 → 直接切换为使用中；需宝石 → 扣宝石后永久拥有并切换）
router.post('/skins/:id/redeem', auth, (req, res) => {
  const r = muyuSkin.redeem(req.user.id, req.params.id);
  if (r.code !== 200) return res.json({ code: r.code, message: r.message, data: { balance: r.balance } });
  res.json({ code: 200, data: { ...r.data, skins: muyuSkin.listForUser(req.user.id), currentSkinId: muyuSkin.currentSkinId(req.user.id) } });
});

// 切换为已拥有的皮肤
router.post('/skin', auth, (req, res) => {
  const id = Number(req.body && req.body.skinId) || 0;
  const skins = muyuSkin.getSkins();
  if (id > 0 && !skins.some((s) => s.id === id)) return res.json({ code: 404, message: '皮肤不存在' });
  if (id > 0 && !muyuSkin.ownedIds(req.user.id).has(id)) return res.json({ code: 403, message: '还没有这个皮肤，先兑换吧' });
  muyuSkin.setCurrentSkinId(req.user.id, id);
  res.json({ code: 200, data: { currentSkinId: id, skins: muyuSkin.listForUser(req.user.id) } });
});

module.exports = router;
