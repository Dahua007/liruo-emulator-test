const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { auth } = require('../middleware/auth');
const { run, get, query, getConfig } = require('../config/db');
const restoreProvider = require('../services/restoreProvider');
const fortuneLedger = require('../services/fortuneLedger');

// 修复相关接口按用户限流：提交与兑换每 10 分钟最多 20 次，防止脚本高频调用占用修复接口
const restoreLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => String((req.user && req.user.id) || req.ip),
  message: { code: 429, message: '操作过于频繁，请稍后再试' }
});

// 只接受本服务上传接口返回的图片地址（HOST + /uploads/...），其他地址一律拒绝
function isOwnUploadUrl(url) {
  const base = String(process.env.HOST || '').replace(/\/+$/, '');
  return url.indexOf(base + '/uploads/') === 0;
}

// 每个用户每天（北京时间）的免费修复次数：非会员 1 次，会员 3 次
const FREE_TOTAL_NORMAL = 1;
const FREE_TOTAL_VIP = 3;
// 免费额度用完后，兑换 1 次修复额度消耗的宝石：取后台「首页配置」的老照片修复消耗宝石，未配置时默认 50
const FORTUNE_COST_DEFAULT = fortuneLedger.RESTORE_EXCHANGE.cost;
function fortuneCost() {
  const n = Math.floor(Number((getConfig('homeConfig') || {}).restoreFortuneCost));
  return Number.isFinite(n) && n > 0 ? n : FORTUNE_COST_DEFAULT;
}

// 北京时间当天的起始时间（UTC）
function beijingDayStart() {
  const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  return new Date(day + 'T00:00:00+08:00').toISOString();
}

// 今天（北京时间）满足条件的记录数
function countToday(sql, userId) {
  const row = get(sql, [userId, beijingDayStart()]);
  return row ? row.count : 0;
}

// 用户每天可用的免费修复次数
function freeTotalFor(user) {
  return user && user.isVip ? FREE_TOTAL_VIP : FREE_TOTAL_NORMAL;
}

// 今天已用掉的免费次数（只统计修复成功的记录）
function freeUsedToday(userId) {
  return countToday("SELECT COUNT(*) as count FROM restore_records WHERE userId = ? AND costType = 'free' AND createTime >= ?", userId);
}

// 今天用宝石额度修复成功的次数
function fortuneUsedToday(userId) {
  return countToday("SELECT COUNT(*) as count FROM restore_records WHERE userId = ? AND costType = 'fortune' AND createTime >= ?", userId);
}

// 今天兑换的修复额度次数
function exchangedToday(userId) {
  return countToday('SELECT COUNT(*) as count FROM restore_exchanges WHERE userId = ? AND createTime >= ?', userId);
}

// 今天已兑换、还没用掉的修复额度
function exchangeLeftToday(userId) {
  return Math.max(0, exchangedToday(userId) - fortuneUsedToday(userId));
}

// 用宝石兑换的额度修复失败时退还：撤回最近一条未使用的兑换记录，并记一条收入明细
// 退还后兑换额度减少 1，宝石余额恢复，用户下次可重新兑换
function refundLatestExchange(userId) {
  const row = get('SELECT id FROM restore_exchanges WHERE userId = ? ORDER BY id DESC LIMIT 1', [userId]);
  if (!row || exchangeLeftToday(userId) <= 0) return false;
  // 退还金额以兑换时记的支出明细为准（期间后台改过兑换数量也能退对），没有明细时按当前配置
  const expense = get("SELECT amount FROM fortune_records WHERE userId = ? AND refType = 'exchange' AND refId = ?", [userId, row.id]);
  const amount = expense && Number(expense.amount) > 0 ? Number(expense.amount) : fortuneCost();
  run('DELETE FROM restore_exchanges WHERE id = ?', [row.id]);
  const refunded = fortuneLedger.record(userId, 'income', '修复失败退还', amount, 'exchangeRefund', row.id);
  console.log('退还修复兑换宝石: 用户', userId, '兑换记录', row.id, '宝石', amount, refunded ? '已到账' : '写入失败');
  return refunded;
}

// 修复服务是否已接入：需要配置 TENCENT_TOKENHUB_API_KEY（照片修复）或 BAIDU_API_KEY、BAIDU_SECRET_KEY（照片上色）
function isServiceReady() {
  return restoreProvider.isReady();
}

// 调用腾讯（修复）/ 百度（上色）处理照片，返回处理后图片的地址
async function callRestoreProvider(url, mode) {
  return restoreProvider.restore({ url, mode });
}

// 修复方式：restore 照片修复 | color 照片上色（both 为旧版修复+上色，仅兼容历史）
function parseMode(value) {
  return value === 'restore' || value === 'color' ? value : 'both';
}

// 正在修复中的用户：同一用户同一时间只处理一张照片，避免重复提交造成重复调用修复接口
const restoringUsers = new Set();

// 免费次数与宝石兑换信息
router.get('/status', auth, async (req, res) => {
  try {
    const freeTotal = freeTotalFor(req.user);
    const freeLeft = Math.max(0, freeTotal - freeUsedToday(req.user.id));
    res.json({
      code: 200,
      data: {
        freeTotal,
        freeLeft,
        cost: fortuneCost(),
        // 已兑换、还没用掉的修复额度
        exchangeLeft: exchangeLeftToday(req.user.id),
        isVip: !!(req.user && req.user.isVip),
        serviceReady: isServiceReady()
      }
    });
  } catch (error) {
    console.error('查询修复次数失败:', error);
    res.status(500).json({ code: 500, message: '查询失败' });
  }
});

// 兑换修复额度：免费额度与已兑换额度都用完时，可兑换 1 次修复额度
// 宝石余额以服务端收支明细为准，余额不足时服务端会拒绝兑换，兑换成功后返回最新余额
router.post('/exchange', auth, restoreLimiter, (req, res) => {
  try {
    const userId = req.user.id;
    const freeTotal = freeTotalFor(req.user);
    const freeLeft = Math.max(0, freeTotal - freeUsedToday(userId));
    if (freeLeft > 0 || exchangeLeftToday(userId) > 0) {
      return res.json({ code: 400, message: '还有可用的修复额度，无需兑换' });
    }
    const cost = fortuneCost();
    // 宝石余额以服务端收支明细为准，余额不足时不能兑换
    if (fortuneLedger.balance(userId) < cost) {
      return res.json({ code: 400, message: '宝石不足 ' + cost + '，无法兑换' });
    }
    const saved = run('INSERT INTO restore_exchanges (userId, createTime) VALUES (?, ?)', [userId, new Date().toISOString()]);
    // 宝石收支明细：记一条支出
    fortuneLedger.record(userId, 'expense', fortuneLedger.RESTORE_EXCHANGE.name, cost, 'exchange', saved.lastInsertRowid);
    console.log('兑换老照片修复额度: 用户', userId, '消耗宝石', cost);
    res.json({ code: 200, message: '兑换成功', data: { exchangeLeft: exchangeLeftToday(userId), balance: fortuneLedger.balance(userId) } });
  } catch (error) {
    console.error('兑换修复额度失败:', error);
    res.status(500).json({ code: 500, message: '兑换失败，请稍后再试' });
  }
});

// 提交修复：成功后才记一次额度（免费额度或宝石兑换的额度）
router.post('/submit', auth, restoreLimiter, async (req, res) => {
  try {
    const url = String((req.body && req.body.url) || '').trim();
    const source = req.body && req.body.source === 'memorial' ? 'memorial' : 'home';
    if (!url) {
      return res.json({ code: 400, message: '请选择要修复的照片' });
    }
    // 只接受本服务上传接口返回的图片地址，拒绝任意外链
    if (!isOwnUploadUrl(url)) {
      return res.json({ code: 400, message: '图片地址无效，请重新上传照片' });
    }

    if (!isServiceReady()) {
      return res.json({ code: 503, message: '修复服务暂未开通，本次不扣免费额度与宝石' });
    }

    // 照片修复与照片上色是两个不同的服务，分别检查是否已开通
    const mode = parseMode(req.body.mode);
    if (!restoreProvider.isModeReady(mode)) {
      return res.json({ code: 503, message: mode === 'color' ? '照片上色暂未开通，本次不扣免费额度与宝石' : '照片修复暂未开通，本次不扣免费额度与宝石' });
    }

    if (restoringUsers.has(req.user.id)) {
      return res.json({ code: 400, message: '上一张照片还在修复中，请稍候' });
    }

    // 先用免费额度，再用宝石兑换的额度；都没有时由小程序弹窗询问是否兑换
    const freeLeft = Math.max(0, freeTotalFor(req.user) - freeUsedToday(req.user.id));
    const exchangeLeft = exchangeLeftToday(req.user.id);
    let costType = 'free';
    if (freeLeft <= 0) {
      if (exchangeLeft > 0) {
        costType = 'fortune';
      } else {
        return res.json({ code: 200, data: { needExchange: true } });
      }
    }

    const startedAt = Date.now();
    let resultUrl;
    restoringUsers.add(req.user.id);
    try {
      resultUrl = await callRestoreProvider(url, mode);
    } catch (error) {
      console.error('老照片修复失败:', error.message, error.detail || '');
      // 用宝石额度修复失败：退还本次兑换的宝石（失败不扣额度）
      if (costType === 'fortune') refundLatestExchange(req.user.id);
      // 照片过大等用户可处理的原因，直接提示原因；其余原因统一提示
      const message = error.exposed ? error.message : '修复失败，本次不扣免费额度与宝石';
      return res.json({ code: 500, message });
    } finally {
      restoringUsers.delete(req.user.id);
    }
    if (!resultUrl) {
      if (costType === 'fortune') refundLatestExchange(req.user.id);
      return res.json({ code: 500, message: '修复失败，本次不扣免费额度与宝石' });
    }
    console.log('老照片修复完成，方式:', mode, '额度:', costType, '耗时:', Date.now() - startedAt, '毫秒');

    run(
      `INSERT INTO restore_records (userId, url, resultUrl, source, costType, mode, createTime)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, url, resultUrl, source, costType, mode, new Date().toISOString()]
    );

    res.json({
      code: 200,
      message: '修复完成',
      data: {
        url: resultUrl,
        freeLeft: costType === 'free' ? Math.max(0, freeLeft - 1) : freeLeft,
        exchangeLeft: exchangeLeftToday(req.user.id)
      }
    });
  } catch (error) {
    console.error('提交老照片修复失败:', error);
    res.status(500).json({ code: 500, message: '修复失败，本次不扣免费额度与宝石' });
  }
});

// 修复历史：当前用户修复成功的记录（用户删除的不展示），按时间倒序分页
router.get('/history', auth, (req, res) => {
  try {
    const userId = req.user.id;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(50, Math.max(1, parseInt(req.query.pageSize, 10) || 20));
    const totalRow = get('SELECT COUNT(*) as count FROM restore_records WHERE userId = ? AND deleted = 0', [userId]);
    const rows = query(
      'SELECT id, url, resultUrl, mode, createTime FROM restore_records WHERE userId = ? AND deleted = 0 ORDER BY id DESC LIMIT ? OFFSET ?',
      [userId, pageSize, (page - 1) * pageSize]
    );
    res.json({
      code: 200,
      data: {
        total: totalRow ? totalRow.count : 0,
        page,
        pageSize,
        list: (rows || []).map((r) => ({
          id: r.id,
          url: r.url || '',
          resultUrl: r.resultUrl || '',
          mode: r.mode || '',
          time: r.createTime || ''
        }))
      }
    });
  } catch (error) {
    console.error('查询修复历史失败:', error);
    res.status(500).json({ code: 500, message: '查询失败' });
  }
});

// 删除一条修复历史：只能删除自己的记录；只做标记不物理删除（免费次数按当天的记录数统计）
router.post('/history/delete', auth, (req, res) => {
  try {
    const userId = req.user.id;
    const id = Number((req.body && req.body.id) || 0);
    if (!id) {
      return res.json({ code: 400, message: '记录不存在' });
    }
    const record = get('SELECT id, userId, deleted FROM restore_records WHERE id = ?', [id]);
    if (!record || record.userId !== userId || record.deleted) {
      return res.json({ code: 400, message: '记录不存在' });
    }
    run('UPDATE restore_records SET deleted = 1 WHERE id = ?', [id]);
    console.log('删除修复历史: 用户', userId, '记录', id);
    res.json({ code: 200, message: '已删除' });
  } catch (error) {
    console.error('删除修复历史失败:', error);
    res.status(500).json({ code: 500, message: '删除失败，请稍后再试' });
  }
});

module.exports = router;
