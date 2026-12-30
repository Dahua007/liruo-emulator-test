const express = require('express');
const router = express.Router();
const { getConfig, query } = require('../config/db');
const { auth } = require('../middleware/auth');
const chanlinConfigService = require('../services/chanlinConfig');

// 获取首页配置（公开接口）
router.get('/home', async (req, res) => {
  const config = getConfig('homeConfig');
  
  // 兼容旧数据：确保佛历功能存在，且在冥想前面
  let functions = config.functions || [];
  const hasCalendar = functions.some(f => f.name === '佛历' || f.path === '/pages/calendar/index');
  if (!hasCalendar) {
    const meditationIndex = functions.findIndex(f => f.name === '冥想' || f.path === '/pages/meditation/index');
    const calendarItem = { id: 4, icon: 'https://picsum.photos/id/1063/100/100', name: '佛历', path: '/pages/calendar/index' };
    if (meditationIndex > -1) {
      functions.forEach((f, i) => {
        if (i >= meditationIndex) f.id = i + 2;
      });
      functions.splice(meditationIndex, 0, calendarItem);
    } else {
      functions.push(calendarItem);
    }
  }

  // 兼容旧数据：确保菩提树功能存在
  const hasBodhi = functions.some(f => f.name === '菩提树' || f.path === '/pages/bodhi/index');
  if (!hasBodhi) {
    const maxId = functions.reduce((max, f) => Math.max(max, f.id || 0), 0);
    functions.push({ id: maxId + 1, icon: 'https://picsum.photos/id/1064/100/100', name: '菩提树', path: '/pages/bodhi/index' });
  }

  // 兼容旧数据：确保莲池功能存在
  const hasLotus = functions.some(f => f.name === '莲池' || f.path === '/pages/lotus/index');
  if (!hasLotus) {
    const maxId = functions.reduce((max, f) => Math.max(max, f.id || 0), 0);
    functions.push({ id: maxId + 1, icon: 'https://picsum.photos/id/1065/100/100', name: '莲池', path: '/pages/lotus/index' });
  }

  // 兼容旧数据：确保放生功能存在
  const hasRelease = functions.some(f => f.name === '放生' || f.path === '/pages/release/index');
  if (!hasRelease) {
    const maxId = functions.reduce((max, f) => Math.max(max, f.id || 0), 0);
    functions.push({ id: maxId + 1, icon: 'https://picsum.photos/id/1066/100/100', name: '放生', path: '/pages/release/index' });
  }

  // 兼容旧数据：确保私语功能存在（替代原纪念日）
  const hasSiyu = functions.some(f => f.name === '私语' || f.path === '/pages/siyu/index');
  if (!hasSiyu) {
    const maxId = functions.reduce((max, f) => Math.max(max, f.id || 0), 0);
    functions.push({ id: maxId + 1, icon: 'https://picsum.photos/id/1067/100/100', name: '私语', path: '/pages/siyu/index' });
  }
  
  // 获取已上架的每日推荐，最多3条
  const now = new Date().toISOString();
  const allRecommends = query('SELECT * FROM daily_recommend WHERE status = 1 ORDER BY sort ASC');
  
  const recommends = allRecommends.filter(r => {
    // 未设置上线时间默认已上线
    if (r.onlineTime && new Date(r.onlineTime) > new Date(now)) return false;
    // 未设置下线时间默认不下线
    if (r.offlineTime && new Date(r.offlineTime) < new Date(now)) return false;
    return true;
  }).slice(0, 3);
  
  res.json({
    code: 200,
    data: {
      // 常规 Banner：可配置多个，按排序依次轮播展示
      banners: config.banners.sort((a, b) => a.sort - b.sort),
      // 活动 Banner：带时间段，首页在时间段内优先展示（由小程序按当前时间判断）
      activityBanners: Array.isArray(config.activityBanners) ? config.activityBanners : [],
      signBanner: config.signBanner,
      // 签到「每日一语」：后台 txt 文件按天切换，返回今日文案（未上传时为 null）
      signLine: require('../services/signText').meta(config.signText),
      // 宝石兑换比例：1 元兑换多少宝石
      fortuneRate: require('../services/fortuneRecharge').rate(),
      entries: config.entries,
      cardBgs: config.cardBgs || { fude: '', siyu: '', restore: '' },
      tools: Array.isArray(config.tools) ? config.tools.slice(0, 3) : [],
      functions: functions,
      recommends
    }
  });
});

// 获取系统配置
router.get('/system', async (req, res) => {
  const systemConfig = getConfig('systemConfig');
  const membershipService = require('../services/membership');
  const PERIODS = membershipService.PERIODS;
  const member = membershipService.memberConfig();
  res.json({
    code: 200,
    data: {
      userAgreement: systemConfig.userAgreement,
      privacyPolicy: systemConfig.privacyPolicy,
      memberDesc: systemConfig.memberDesc,
      // 会员等级列表（最多 4 个，按后台配置顺序；每个等级含名称 / 价格 / 周期文案）
      memberLevels: require('../services/membership').memberLevels().map(l => ({
        id: l.id,
        name: l.name,
        price: l.price,
        period: l.period,
        periodText: PERIODS[l.period].label,
        periodUnit: PERIODS[l.period].unit
      })),
      // 兼容旧版小程序：取第一个等级
      memberPrice: member.price,
      // 会员等级名称 / 周期（7d / 1m / 1y / forever）及周期文案（如「一年」）
      memberName: member.name,
      memberPeriod: member.period,
      memberPeriodText: member.periodLabel,
      memberPeriodUnit: member.periodUnit
    }
  });
});

// App 公开配置（公开只读接口，无需登录，不含任何用户数据）
// 背景：禅林列表/详情、纪念详情原接口均需登录（匿名 401），App 未接登录前拿不到后台配置；
// 本接口只下发后台展示配置（佛像列表、横幅、三图、添油/点烛/献花选项、同修人数快照、
// 签到每日一语 signText、释归生灵 releaseConfig），
// 锁定状态一律按「非会员」规则计算（佛像前 2 尊免费、vipOnly 选项 locked），
// 登录后各页仍走原需登录接口拿用户态数据，本接口不替代它们。
router.get('/app', async (req, res) => {
  try {
    const rows = query('SELECT * FROM buddhas WHERE status = 1 ORDER BY sort ASC');
    // normalize 保证旧/空配置也有完整结构（标题、默认选项、固定标签）
    const chanlinConfig = chanlinConfigService.normalizeChanlinConfig(
      getConfig('chanlinConfig') || {},
      rows.map(b => b.id)
    );
    const homeConfig = getConfig('homeConfig') || {};
    // 香炉图全佛像通用：取「首页配置」里的香炉图片（与 /chanlin/buddhas/:id 一致）
    const incenseImage = homeConfig.incenseImage || '';

    // 签到「每日一语」完整配置（只读展示文案，无用户数据）：供东京 App 服务
    // scripts/sync-config.js 同步到本地 homeConfig.signText，使东京 /config/home
    // 的 signLine 与国内一致。未上传/已删除时为 null（与 /config/home 的
    // signLine=null 语义一致）。只下发 lines/startDate/updatedAt 三个字段。
    const rawSignText = homeConfig.signText;
    const signText = (rawSignText && Array.isArray(rawSignText.lines) && rawSignText.lines.length)
      ? {
          lines: rawSignText.lines.map(l => String(l)),
          startDate: typeof rawSignText.startDate === 'string' ? rawSignText.startDate : '',
          updatedAt: typeof rawSignText.updatedAt === 'string' ? rawSignText.updatedAt : ''
        }
      : null;

    // 释归生灵配置（只读展示配置，无用户数据）：供东京同步脚本写入本地
    // releaseConfig；/release/status 需登录，东京此前拿不到生灵列表。
    // 只下发 dailyLimit + animals 的展示字段（id/name/emoji/image）。
    const rawRelease = getConfig('releaseConfig') || {};
    const releaseConfig = {
      dailyLimit: Number(rawRelease.dailyLimit) > 0 ? Math.floor(Number(rawRelease.dailyLimit)) : 9,
      animals: (Array.isArray(rawRelease.animals) ? rawRelease.animals : [])
        .filter(a => a && a.id !== undefined && a.id !== null && a.id !== '' && a.name)
        .map(a => ({
          id: a.id,
          name: String(a.name),
          emoji: typeof a.emoji === 'string' ? a.emoji : '',
          image: typeof a.image === 'string' ? a.image : ''
        }))
    };

    // 展示字段最小化：不下发 egg 彩蛋配置等非展示字段
    const buddhas = rows.map((b, index) => ({
      id: b.id,
      name: b.name || '',
      image: b.image || '',
      cardImage: b.cardImage || '',
      description: b.description || '',
      // 详情页长明灯/香炉图：本尊配置优先，缺失回退后台通用图（与详情接口一致）
      lampImage: b.lampImage || chanlinConfig.defaultLampImage || '',
      incenseImage: b.incenseImage || incenseImage,
      isFree: !!b.isFree,
      sort: b.sort || 0,
      // 非会员规则：前 2 尊免费，其余锁定（与 /chanlin/buddhas 非会员分支一致）
      locked: index >= 2
    }));

    const tags = (chanlinConfig.tags || [])
      .filter(t => t && t.buddhaId)
      .map(t => ({ id: t.id, buddhaId: t.buddhaId }));

    // 献花选项（非会员档，字段与 /monument/detail/:id 的 flowerSheet.options 一致）
    const flowers = (chanlinConfig.flowers || []).slice(0, 4).map(f => ({
      key: f.key,
      label: f.label,
      image: f.image || '',
      desc: Number(f.cost) > 0 ? (f.desc || `${f.cost} 宝石`) : (f.desc || '免费'),
      cost: Number(f.cost) || 0,
      free: Number(f.cost) === 0,
      vipOnly: !!f.vipOnly,
      locked: !!f.vipOnly
    }));

    // 纯配置接口，允许短缓存；online 快照带 seed/start/serverNow，客户端按秒自行推进，缓存不影响人数
    res.set('Cache-Control', 'public, max-age=60');
    res.json({
      code: 200,
      data: {
        chanlinBanner: chanlinConfig.banner,
        buddhas,
        tags,
        buddhaBg: chanlinConfig.buddhaBg || '',
        defaultLampImage: chanlinConfig.defaultLampImage || '',
        incenseImage,
        // 添油弹窗（非会员档）
        oilSheet: {
          title: chanlinConfig.oil.title,
          subtitle: chanlinConfig.oil.subtitle,
          options: chanlinConfigService.optionsForUser(chanlinConfig.oil.options, false)
        },
        // 顶部「此刻 N 人与你同修」快照（与详情接口一致）
        online: chanlinConfigService.onlineSnapshot(),
        // 纪念详情通用图：背景图与蜡烛图（与 /monument/detail/:id 的 cardBg/candleImage 同源）
        monumentBg: chanlinConfig.monumentBg || '',
        monumentCandleImage: chanlinConfig.monumentCandleImage || '',
        flowers,
        // 点烛 / 献花弹窗标题与选项（非会员档）
        candleSheet: {
          title: chanlinConfig.candle.title,
          subtitle: chanlinConfig.candle.subtitle,
          options: chanlinConfigService.optionsForUser(chanlinConfig.candle.options, false)
        },
        flowerSheet: {
          title: chanlinConfig.flowerTitle,
          subtitle: chanlinConfig.flowerSubtitle,
          options: flowers
        },
        // 只读同步字段（无用户数据）：东京 sync-config.js 拉取后写本地 DB，
        // 见上方 signText / releaseConfig 的构造说明
        signText,
        releaseConfig
      }
    });
  } catch (err) {
    console.error('获取 App 公开配置失败', err);
    res.status(500).json({ code: 500, message: '服务器内部错误' });
  }
});

// 获取我的福卡列表
router.get('/fuka/list', auth, async (req, res) => {
  const fukas = query('SELECT * FROM user_fukas WHERE userId = ? ORDER BY createTime DESC', [req.user.id]);
  
  res.json({
    code: 200,
    data: fukas
  });
});

// 获取我的祈福列表
router.get('/prayer/list', auth, async (req, res) => {
  const prayers = query('SELECT * FROM user_prayers WHERE userId = ? ORDER BY createTime DESC', [req.user.id])
    .map(p => ({
      ...p,
      contentShort: p.content.length > 30 ? p.content.substring(0, 30) + '...' : p.content
    }));
  
  res.json({
    code: 200,
    data: prayers
  });
});

module.exports = router;
