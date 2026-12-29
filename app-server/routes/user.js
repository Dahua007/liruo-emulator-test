const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const axios = require('axios');
const moment = require('moment');
const { get, query, run, getConfig, setConfig } = require('../config/db');
const { auth, loginLimiter } = require('../middleware/auth');
const fortuneTask = require('../services/fortuneTask');
const chanlinConfigService = require('../services/chanlinConfig');
const membershipService = require('../services/membership');
const signRanking = require('../services/signRanking');
const { checkTextContent } = require('../utils/security');

/* ===== 新用户体验会员开关（方便以后随时恢复）=====
 * TRIAL_HOURS = 新用户注册赠送的体验会员小时数。
 *   0   → 不赠送体验会员，新用户直接是非会员（当前设置）
 *   72  → 赠送72小时（3天）体验会员，以此类推
 * 想恢复赠送时，只需把下面的 0 改成对应小时数，无需改动其它代码。
 */
const TRIAL_HOURS = 0;

// 微信登录
router.post('/wxlogin', loginLimiter, async (req, res) => {
  try {
    const { code, nickname, avatar, inviterId } = req.body;
    
    // 微信登录：用code换真实openid
    let openid;
    let sessionKey = '';
    const appid = process.env.WECHAT_APPID || process.env.WX_APPID;
    const secret = process.env.WECHAT_SECRET || process.env.WX_SECRET;
    
    if (appid && secret && appid !== 'your_wx_appid' && code && code !== 'mockCode') {
      // 正式环境调用微信接口
      try {
        const wxRes = await axios.get('https://api.weixin.qq.com/sns/jscode2session', {
          params: {
            appid: appid,
            secret: secret,
            js_code: code,
            grant_type: 'authorization_code'
          }
        });
        
        if (wxRes.data.openid) {
          openid = wxRes.data.openid;
          sessionKey = wxRes.data.session_key || '';
        } else {
          console.error('微信登录失败:', wxRes.data);
          return res.status(400).json({ code: 400, message: '微信登录失败：' + (wxRes.data.errmsg || '未知错误') });
        }
      } catch (err) {
        console.error('调用微信接口失败:', err.message);
        return res.status(500).json({ code: 500, message: '登录服务异常' });
      }
    } else {
      // 本地开发模拟，用code作为openid
      openid = code || 'test_' + Date.now();
      sessionKey = 'mock_session_key_' + Date.now();
    }
    
    let user = get('SELECT * FROM users WHERE openid = ?', [openid]);
    
    if (!user) {
      // 新用户注册
      const now = new Date().toISOString();
      
      // 新用户体验会员：TRIAL_HOURS>0 才赠送，为0则直接是非会员
      const grantTrial = TRIAL_HOURS > 0;
      let trialExpire = null;
      if (grantTrial) {
        const t = new Date();
        t.setHours(t.getHours() + TRIAL_HOURS);
        trialExpire = t.toISOString();
      }
      const newIsVip = grantTrial ? 1 : 0;
      const newVipType = grantTrial ? 1 : 0;
      
      // 生成唯一昵称：礼若用户 + 六位自增数字（统一用这个，避免默认昵称重复）
      let nickCounter = getConfig('user_nickname_counter') || 100000;
      const userNickname = `礼若用户${nickCounter}`;
      // 计数器+1保存
      setConfig('user_nickname_counter', nickCounter + 1);
      
      // 默认头像固定，不用前端传的，避免每次都变
      const defaultAvatar = 'https://thirdwx.qlogo.cn/mmopen/vi_32/POgEwh4mIHO4nibH0KlMECNjjGxQUq24ZEaGT4poC6icRiccVGKSyXwibcPq4BWmiaIGuG1icwxaQX6grC9VemZoJ8rg/132';
      
      const result = run(`
        INSERT INTO users (openid, nickname, avatar, isVip, vipType, vipExpireTime, continuousSignDays, lastSignDate, totalWorshipDays, lastWorshipDate, monumentCount, showMonument, buddhaSort, inviteCount, invitedBy, createTime, isAdmin, sessionKey)
        VALUES (?, ?, ?, ?, ?, ?, 0, null, 0, null, 0, 1, null, 0, null, ?, 0, ?)
      `, [openid, userNickname, defaultAvatar, newIsVip, newVipType, trialExpire, now, sessionKey]);
      
      // 获取新创建的用户
      user = get('SELECT * FROM users WHERE id = ?', [result.lastInsertRowid]);
      if (!user) {
        user = get('SELECT * FROM users WHERE openid = ?', [openid]);
      }

      // 处理邀请逻辑
      if (inviterId && parseInt(inviterId) && parseInt(inviterId) !== user.id) {
        const inviter = get('SELECT * FROM users WHERE id = ?', [parseInt(inviterId)]);
        if (inviter) {
          // 更新被邀请人
          run('UPDATE users SET invitedBy = ? WHERE id = ?', [inviter.id, user.id]);
          user.invitedBy = inviter.id;
          
          // 更新邀请人邀请数
          const newInviteCount = (inviter.inviteCount || 0) + 1;

          // 宝石任务「邀好友得宝石」：邀请逻辑只在新用户首次注册时执行，所以已是注册用户的不计入
          fortuneTask.grant(inviter.id, 'invite');
          
          // 邀请满20人自动开通会员（时长按系统配置的会员周期）
          if (newInviteCount >= 20 && !inviter.isVip) {
            const member = membershipService.memberConfig();
            run('UPDATE users SET inviteCount = ? WHERE id = ?', [newInviteCount, inviter.id]);
            const expireDate = membershipService.grantVip(inviter.id, { period: member.period });
            
            // 插入邀请会员订单记录
            const inviteOrderId = 'INVITE' + Date.now();
            run(`
              INSERT INTO orders (id, userId, nickname, type, price, status, createTime, payTime, vipName, vipPeriod)
              VALUES (?, ?, ?, 'invite_member', 0, 2, ?, ?, ?, ?)
            `, [inviteOrderId, inviter.id, inviter.nickname, now, now, member.name, member.period]);
          } else {
            run('UPDATE users SET inviteCount = ? WHERE id = ?', [newInviteCount, inviter.id]);
          }
        }
      }
    } else {
      // 老用户登录：只更新session_key，不更新昵称和头像
      // 昵称和头像只有用户主动修改的时候才更新，避免每次登录头像都变
      const updates = [];
      const params = [];
      
      // 每次登录都更新session_key
      if (sessionKey) {
        updates.push('sessionKey = ?');
        params.push(sessionKey);
      }
      
      if (updates.length > 0) {
        params.push(user.id);
        run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);
        
        // 重新获取用户
        user = get('SELECT * FROM users WHERE id = ?', [user.id]);
      }
    }
    
    // 转换数字布尔值
    user.isVip = !!user.isVip;
    user.showMonument = !!user.showMonument;
    user.isAdmin = !!user.isAdmin;
    
    // 生成token
    const token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET, {
      expiresIn: process.env.JWT_EXPIRES_IN
    });
    
    res.json({
      code: 200,
      data: {
        token,
        userInfo: {
          id: user.id,
          nickname: user.nickname,
          avatar: user.avatar,
          isVip: user.isVip,
          vipType: user.vipType || 0,
          vipExpireTime: user.vipExpireTime,
          continuousSignDays: user.continuousSignDays,
          totalWorshipDays: user.totalWorshipDays,
          showMonument: user.showMonument
        }
      }
    });
  } catch (error) {
    console.error('登录失败:', error);
    res.status(500).json({ code: 500, message: '登录失败' });
  }
});

// 获取用户信息
router.get('/info', auth, async (req, res) => {
  const user = req.user;
  
  // 统计用户福卡和祈福数量
  const fukaResult = get('SELECT COUNT(*) as count FROM user_fukas WHERE userId = ?', [user.id]);
  const prayerResult = get('SELECT COUNT(*) as count FROM user_prayers WHERE userId = ?', [user.id]);
  const monumentResult = get('SELECT COUNT(*) as count FROM monuments WHERE userId = ?', [user.id]);
  
  res.json({
    code: 200,
    data: {
      id: user.id,
      nickname: user.nickname,
      avatar: user.avatar,
      isVip: user.isVip,
      vipType: user.vipType || 0,
      vipExpireTime: user.vipExpireTime,
      continuousSignDays: user.continuousSignDays,
      totalWorshipDays: user.totalWorshipDays,
      fukaCount: fukaResult ? fukaResult.count : 0,
      prayerCount: prayerResult ? prayerResult.count : 0,
      showMonument: user.showMonument,
      monumentCount: monumentResult ? monumentResult.count : 0,
      inviteCount: user.inviteCount || 0
    }
  });
});

// 更新用户信息
router.post('/update', auth, async (req, res) => {
  const { nickname, avatar } = req.body;

  // 昵称：内容安全检测（资料场景）
  if (nickname) {
    const securityCheck = await checkTextContent(nickname, { userId: req.user.id, scene: 1 });
    if (!securityCheck.pass) {
      return res.json({ code: 400, message: securityCheck.message });
    }
  }

  const updates = [];
  const params = [];
  if (nickname) {
    updates.push('nickname = ?');
    params.push(nickname);
  }
  if (avatar) {
    updates.push('avatar = ?');
    params.push(avatar);
  }
  
  if (updates.length === 0) {
    return res.json({ code: 200, message: '更新成功' });
  }
  
  params.push(req.user.id);
  run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);
  
  res.json({ code: 200, message: '更新成功' });
});

// 签到
router.post('/sign', auth, async (req, res) => {
  const user = get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  
  // 用原生Date计算日期，避免时区问题
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  
  if (user.lastSignDate === today) {
    return res.status(400).json({ code: 400, message: '今日已签到' });
  }
  
  const yesterdayDate = new Date(now);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const yesterday = `${yesterdayDate.getFullYear()}-${String(yesterdayDate.getMonth() + 1).padStart(2, '0')}-${String(yesterdayDate.getDate()).padStart(2, '0')}`;
  
  let newContinuousDays;
  if (user.lastSignDate === yesterday) {
    newContinuousDays = user.continuousSignDays + 1;
  } else {
    newContinuousDays = 1;
  }
  
  run('UPDATE users SET continuousSignDays = ?, lastSignDate = ? WHERE id = ?', [newContinuousDays, today, user.id]);
  
  // 宝石任务「每日签到」：签到成功后发放一次宝石
  const fortune = fortuneTask.grant(req.user.id, 'signin');

  // 签到掉落福卡：新用户第一次签到必掉；其余只在后台「福卡掉落时间」指定的日期掉落
  let fuka = null;
  const isFirstSign = !user.lastSignDate;
  const homeConfig = getConfig('homeConfig') || {};
  const dropDates = Array.isArray(homeConfig.fukaDropDates) ? homeConfig.fukaDropDates : [];
  if (isFirstSign || dropDates.indexOf(today) > -1) {
    const { pool } = chanlinConfigService.fukaPool();
    if (pool.length) {
      // 等概率随机一张福卡背景（普通 / 活动图池由后台开关决定）
      const bgUrl = chanlinConfigService.pickUniform(pool);
      const result = run(`
        INSERT INTO user_fukas (userId, buddhaId, buddhaName, buddhaImage, type, background, date, createTime)
        VALUES (?, ?, ?, ?, 'fuka', ?, ?, ?)
      `, [user.id, null, '每日签到', '', bgUrl, today, new Date().toISOString()]);
      fuka = get('SELECT * FROM user_fukas WHERE id = ?', [result.lastInsertRowid]);
    }
  }

  res.json({
    code: 200,
    data: {
      continuousSignDays: newContinuousDays,
      message: '签到成功',
      fortuneReward: fortune.fortuneReward,
      fortuneEarned: fortune.fortuneEarned,
      fortuneBalance: fortune.fortuneBalance,
      fuka
    }
  });
});

// 获取签到状态
// 记录最近一次进入小程序首页的时间（后台「用户管理」展示）
router.post('/home-visit', auth, async (req, res) => {
  run('UPDATE users SET lastHomeAt = ? WHERE id = ?', [new Date().toISOString(), req.user.id]);
  res.json({ code: 200 });
});

// 记录页面访问（后台「数据统计」展示累计 / 今日访问人数）；同一用户同一页面每天只记一条
const PAGE_VISIT_KEYS = ['calendar', 'sleep', 'fude'];
router.post('/page-visit', auth, async (req, res) => {
  const page = String((req.body || {}).page || '');
  if (PAGE_VISIT_KEYS.indexOf(page) === -1) return res.status(400).json({ code: 400, message: '页面类型不正确' });
  run('INSERT OR IGNORE INTO page_visits (userId, page, date, createTime) VALUES (?, ?, ?, ?)',
    [req.user.id, page, fortuneTask.todayStr(), new Date().toISOString()]);
  res.json({ code: 200 });
});

router.get('/sign/status', auth, async (req, res) => {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const isSigned = req.user.lastSignDate === today;
  
  res.json({
    code: 200,
    data: {
      isSigned,
      continuousSignDays: req.user.continuousSignDays
    }
  });
});

// 签到排行榜：读取每天北京时间 0 点生成的快照（连续签到天数前 20），小程序端一天只拉一次
router.get('/ranking', async (req, res) => {
  const data = signRanking.list();
  res.json({
    code: 200,
    // date：快照日期（北京时间），小程序端据此做本地缓存，同一天不再重复请求
    date: data.date,
    data: data.list
  });
});

// 更新设置
router.post('/settings', auth, async (req, res) => {
  const { showMonument, buddhaSort } = req.body;
  
  const updates = [];
  const params = [];
  
  if (showMonument !== undefined) {
    updates.push('showMonument = ?');
    params.push(showMonument ? 1 : 0);
  }
  if (buddhaSort !== undefined) {
    updates.push('buddhaSort = ?');
    params.push(buddhaSort);
  }
  
  if (updates.length === 0) {
    return res.json({ code: 200, message: '设置保存成功' });
  }
  
  params.push(req.user.id);
  run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);
  
  res.json({ code: 200, message: '设置保存成功' });
});

// 退出登录
router.post('/logout', auth, async (req, res) => {
  res.json({ code: 200, message: '退出成功' });
});

// 注销账号
router.post('/delete', auth, async (req, res) => {
  const userId = req.user.id;
  
  // 删除用户相关数据
  run('DELETE FROM users WHERE id = ?', [userId]);
  run('DELETE FROM user_fukas WHERE userId = ?', [userId]);
  run('DELETE FROM user_prayers WHERE userId = ?', [userId]);
  // 祈福墙：同步清理该用户的随喜记录，以及其心愿下别人的随喜
  run('DELETE FROM prayer_likes WHERE userId = ?', [userId]);
  run('DELETE FROM prayer_likes WHERE prayerId NOT IN (SELECT id FROM user_prayers)');
  run('DELETE FROM monuments WHERE userId = ?', [userId]);
  run('DELETE FROM user_records WHERE userId = ?', [userId]);
  
  res.json({ code: 200, message: '账号注销成功' });
});

module.exports = router;
