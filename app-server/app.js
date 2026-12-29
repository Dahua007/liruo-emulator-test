require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { initDB } = require('./config/db');
const { limiter } = require('./middleware/auth');
const { startReminderScheduler } = require('./services/reminderScheduler');
const { startVipDailyScheduler } = require('./services/fortuneLedger');
const { startXpayReconcileScheduler } = require('./services/xpayReconcile');
const { startScheduler: startSignRankingScheduler } = require('./services/signRanking');

// 全局异常捕获，防止进程意外退出
process.on('uncaughtException', (err) => {
  console.error('【未捕获异常】', err.message, err.stack);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('【未处理Promise拒绝】', reason);
});

const app = express();

// 信任代理，解决Nginx反代后X-Forwarded-For的问题
app.set('trust proxy', 1);

// 中间件
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// 静态文件服务（上传的文件）
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use('/admin', express.static(path.join(__dirname, '../admin')));

// 接口限流（仅对API接口生效，静态资源不计入）
app.use('/api', limiter);

// 路由
app.use('/api/user', require('./routes/user'));
// App 登录（Google/手机号）：隔离加载，模块/依赖异常只影响 App 登录，绝不拖垮小程序现有接口
try {
  app.use('/api/app-auth', require('./routes/appAuth'));
} catch (e) {
  console.error('App 登录模块加载失败（小程序接口不受影响）:', e.message);
}
app.use('/api/config', require('./routes/config'));
app.use('/api/content', require('./routes/content'));
app.use('/api/chanlin', require('./routes/chanlin'));
app.use('/api/monument', require('./routes/monument'));
app.use('/api/upload', require('./routes/upload'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/pay', require('./routes/pay'));
app.use('/api/xpay', require('./routes/xpay'));
app.use('/api/bodhi', require('./routes/bodhi'));
app.use('/api/lotus', require('./routes/lotus'));
app.use('/api/release', require('./routes/release'));
app.use('/api/anniversary', require('./routes/anniversary'));
app.use('/api/siyu', require('./routes/siyu'));
app.use('/api/restore', require('./routes/restore'));
app.use('/api/fortune', require('./routes/fortune'));
app.use('/api/meditation', require('./routes/meditation'));
app.use('/api/duo', require('./routes/duo'));

// 管理后台路由
app.get('/admin/*', (req, res) => {
  res.sendFile(path.join(__dirname, '../admin/index.html'));
});

// 根路由
app.get('/', (req, res) => {
  res.json({
    name: '禅林小程序后端服务',
    version: '1.0.0',
    status: 'running',
    admin: '/admin'
  });
});

// 错误处理中间件
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ code: 500, message: '服务器内部错误' });
});

// 404处理
app.use((req, res) => {
  res.status(404).json({ code: 404, message: '接口不存在' });
});

const PORT = process.env.PORT || 3000;

// 初始化数据库并启动服务
async function startServer() {
  await initDB();
  app.listen(PORT, () => {
    console.log(`
=================================
  禅林小程序服务已启动
  服务地址: https://api.linshan.xyz:${PORT}
  管理后台: https://admin.linshan.xyz:${PORT}/admin
=================================
    `);
    // 启动纪念日提醒定时任务
    startReminderScheduler();
    // 启动会员每日宝石定时发放（北京时间每天 0 点）
    startVipDailyScheduler();
    // 启动签到排行榜定时生成（北京时间每天 0 点后生成当日快照）
    startSignRankingScheduler();
    // 启动虚拟支付主动查单补发（每 5 分钟向微信 query_order 核对待支付订单）
    startXpayReconcileScheduler();
  });
}

startServer();