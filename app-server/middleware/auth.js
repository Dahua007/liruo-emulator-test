const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const { get, run } = require('../config/db');

// JWT认证中间件
const auth = async (req, res, next) => {
  try {
    const token = req.header('Authorization')?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ code: 401, message: '请先登录' });
    }
    
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    
    const user = get('SELECT * FROM users WHERE id = ?', [decoded.userId]);
    if (!user) {
      return res.status(401).json({ code: 401, message: '用户不存在' });
    }

    // 检查会员是否过期
    if (user.isVip && user.vipExpireTime && new Date(user.vipExpireTime) < new Date()) {
      user.isVip = 0;
      user.vipExpireTime = null;
      user.vipType = 0;
      run('UPDATE users SET isVip = 0, vipExpireTime = null, vipType = 0 WHERE id = ?', [user.id]);
    }

    // 转换数字布尔值为布尔类型
    user.isVip = !!user.isVip;
    user.showMonument = !!user.showMonument;
    user.isAdmin = !!user.isAdmin;

    req.user = user;
    next();
  } catch (error) {
    return res.status(401).json({ code: 401, message: '登录已过期，请重新登录' });
  }
};

// 管理员认证中间件
const adminAuth = async (req, res, next) => {
  try {
    const token = req.header('Authorization')?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ code: 401, message: '请先登录' });
    }
    
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    
    const admin = get('SELECT * FROM admins WHERE id = ?', [decoded.adminId]);
    if (!admin) {
      return res.status(401).json({ code: 401, message: '管理员不存在' });
    }
    
    req.admin = admin;
    next();
  } catch (error) {
    return res.status(401).json({ code: 401, message: '登录已过期，请重新登录' });
  }
};

// 接口限流
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15分钟
  max: 500, // 限制每个IP 15分钟内最多500个API请求
  message: {
    code: 429,
    message: '请求过于频繁，请稍后再试'
  },
  standardHeaders: true,
  legacyHeaders: false
});

// 登录接口限流
const loginLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1小时
  max: 20, // 1小时最多20次登录
  message: {
    code: 429,
    message: '登录过于频繁，请稍后再试'
  }
});

// 通用认证中间件（用户/管理员都可访问）
const commonAuth = async (req, res, next) => {
  try {
    const token = req.header('Authorization')?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ code: 401, message: '请先登录' });
    }
    
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    
    // 先找普通用户
    if (decoded.userId) {
      const user = get('SELECT * FROM users WHERE id = ?', [decoded.userId]);
      if (user) {
        // 检查会员是否过期
        if (user.isVip && user.vipExpireTime && new Date(user.vipExpireTime) < new Date()) {
          user.isVip = 0;
          user.vipExpireTime = null;
          user.vipType = 0;
          run('UPDATE users SET isVip = 0, vipExpireTime = null, vipType = 0 WHERE id = ?', [user.id]);
        }
        // 转换数字布尔值
        user.isVip = !!user.isVip;
        user.showMonument = !!user.showMonument;
        user.isAdmin = !!user.isAdmin;
        req.user = user;
        return next();
      }
    }
    // 再找管理员
    if (decoded.adminId) {
      const admin = get('SELECT * FROM admins WHERE id = ?', [decoded.adminId]);
      if (admin) {
        req.admin = admin;
        req.user = { id: 0, isVip: true }; // 给个默认用户对象，避免后续报错
        return next();
      }
    }
    
    return res.status(401).json({ code: 401, message: '用户不存在' });
  } catch (error) {
    return res.status(401).json({ code: 401, message: '登录已过期，请重新登录' });
  }
};

module.exports = { auth, adminAuth, commonAuth, limiter, loginLimiter };