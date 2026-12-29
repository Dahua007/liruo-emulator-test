// 老照片修复服务
// 照片修复（restore）：腾讯云 TokenHub WAND 图像修复（异步任务：提交后轮询结果，再下载转存到本服务上传目录）
// 照片上色（color）：百度智能云黑白图像上色
// both（旧版修复+上色，仅兼容历史）：先腾讯修复，再百度上色
// 需要在 .env 配置 TENCENT_TOKENHUB_API_KEY（修复）、BAIDU_API_KEY + BAIDU_SECRET_KEY（上色）
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const querystring = require('querystring');

// ---------- 腾讯云 TokenHub：照片修复 ----------
const TENCENT_BASE = process.env.TENCENT_WAND_BASE || 'https://tokenhub.tencentmaas.com/v1/wand/tool';
const TENCENT_REPAIR_API = TENCENT_BASE + '/image-repair';
const TENCENT_TASK_API = TENCENT_REPAIR_API + '/tasks/';
const TENCENT_TIMEOUT = 15000;
// 提交后服务端轮询的最长时间（小程序请求默认超时 60 秒）
const TENCENT_POLL_TIMEOUT = 50000;
const TENCENT_POLL_INTERVAL = 2000;
// 结果图片下载上限
const MAX_RESULT_BYTES = 20 * 1024 * 1024;

// ---------- 百度智能云：照片上色 ----------
const BAIDU_BASE = process.env.BAIDU_API_BASE || 'https://aip.baidubce.com';
const BAIDU_IMAGE_API = BAIDU_BASE + '/rest/2.0/image-process/v1/';
const BAIDU_TOKEN_API = BAIDU_BASE + '/oauth/2.0/token';
const BAIDU_TOKEN_TIMEOUT = 15000;
const BAIDU_IMAGE_TIMEOUT = 60000;

// 修复结果保存到自己的上传目录，避免第三方返回的地址过期
const uploadsDir = path.join(__dirname, '../uploads');
// 百度接口限制：图片 base64 编码后不超过 10M；本地原图文件大小的上限（字节）
const MAX_BASE64_LENGTH = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

// 是否已配置腾讯修复密钥
function isTencentReady() {
  return !!process.env.TENCENT_TOKENHUB_API_KEY;
}

// 是否已配置百度上色密钥
function isBaiduReady() {
  return !!(process.env.BAIDU_API_KEY && process.env.BAIDU_SECRET_KEY);
}

// 修复服务是否已接入（任一方式可用即视为已接入）
function isReady() {
  return isTencentReady() || isBaiduReady();
}

// 指定修复方式是否可用：restore / both 需要腾讯，color 需要百度，both 两者都需要
function isModeReady(mode) {
  if (mode === 'restore') return isTencentReady();
  if (mode === 'color') return isBaiduReady();
  if (mode === 'both') return isTencentReady() && isBaiduReady();
  return false;
}

// 读取原图：只读取本服务上传目录里的文件（小程序上传接口返回的 /uploads/ 地址），不联网下载任何外部地址，
// 防止接口被当作代理访问服务器内网、云元数据或任意外链
async function loadImageBuffer(url) {
  const marker = '/uploads/';
  const index = url.indexOf(marker);
  if (index === -1) throw new Error('图片地址无效');
  const relative = decodeURIComponent(url.slice(index + marker.length).split('?')[0]);
  const file = path.resolve(uploadsDir, relative);
  if (file.indexOf(uploadsDir + path.sep) !== 0) throw new Error('图片路径无效');
  const stat = await fs.promises.stat(file);
  if (stat.size > MAX_FILE_BYTES) {
    const error = new Error('照片过大，请换一张 8MB 以内的照片');
    error.exposed = true;
    throw error;
  }
  return fs.promises.readFile(file);
}

// 根据文件头判断图片类型（腾讯接口的 base64 入参需要带 mime）
function imageMime(buffer) {
  if (buffer.length > 3 && buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png';
  if (buffer.length > 12 && buffer.slice(0, 4).toString() === 'RIFF' && buffer.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  return 'image/jpeg';
}

function tencentHeaders() {
  return { Authorization: 'Bearer ' + process.env.TENCENT_TOKENHUB_API_KEY, 'Content-Type': 'application/json' };
}

// 提交腾讯修复任务，返回 task_id
async function submitTencentTask(buffer) {
  const res = await axios.post(
    TENCENT_REPAIR_API,
    { image_url: 'data:' + imageMime(buffer) + ';base64,' + buffer.toString('base64') },
    { timeout: TENCENT_TIMEOUT, headers: tencentHeaders(), maxContentLength: Infinity }
  );
  const data = res.data || {};
  if (!data.task_id) {
    const error = new Error('腾讯图像修复接口返回失败');
    error.detail = JSON.stringify(data).slice(0, 300);
    throw error;
  }
  return data.task_id;
}

// 轮询任务直到完成，失败或超时抛错
async function waitTencentTask(taskId) {
  const deadline = Date.now() + TENCENT_POLL_TIMEOUT;
  let lastStatus = '';
  while (Date.now() < deadline) {
    const res = await axios.get(TENCENT_TASK_API + encodeURIComponent(taskId), { timeout: TENCENT_TIMEOUT, headers: tencentHeaders() });
    const data = res.data || {};
    lastStatus = data.status || '';
    if (data.status === 'completed') {
      const fileUrl = data.output && data.output.file_url;
      if (!fileUrl) throw new Error('腾讯图像修复接口未返回结果图片');
      return fileUrl;
    }
    if (data.status === 'failed') {
      const error = new Error('腾讯图像修复任务失败');
      error.detail = data.error ? data.error.code + ' ' + data.error.message : '';
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, TENCENT_POLL_INTERVAL));
  }
  const error = new Error('修复处理时间较长，请稍后再试');
  error.detail = '轮询超时，最后状态: ' + lastStatus;
  error.exposed = true;
  throw error;
}

// 下载腾讯返回的结果图（临时地址 24 小时过期，必须转存）
async function downloadTencentResult(fileUrl) {
  const res = await axios.get(fileUrl, { responseType: 'arraybuffer', timeout: TENCENT_TIMEOUT, maxContentLength: MAX_RESULT_BYTES });
  return Buffer.from(res.data);
}

// 调用腾讯接口修复照片，返回修复后的图片
// 接口返回非 2xx 时（如 402 未开通后付费 / 余额不足、429 限流），把状态码和响应体带进日志便于排查
async function repairByTencent(buffer) {
  try {
    const taskId = await submitTencentTask(buffer);
    const fileUrl = await waitTencentTask(taskId);
    return await downloadTencentResult(fileUrl);
  } catch (error) {
    if (error && error.response && !error.detail) {
      const body = error.response.data;
      error.detail = 'HTTP ' + error.response.status + ' ' + (typeof body === 'string' ? body.slice(0, 300) : JSON.stringify(body || {}).slice(0, 300));
      error.message = '腾讯图像修复接口请求失败';
    }
    throw error;
  }
}

// ---------- 百度：上色 ----------
// 访问凭证在内存中缓存，过期前 10 分钟自动更换
let tokenCache = { token: '', expiresAt: 0 };

// 获取访问凭证（access_token）
async function getBaiduToken(force) {
  if (!force && tokenCache.token && Date.now() < tokenCache.expiresAt) return tokenCache.token;
  const res = await axios.post(BAIDU_TOKEN_API, querystring.stringify({
    grant_type: 'client_credentials',
    client_id: process.env.BAIDU_API_KEY,
    client_secret: process.env.BAIDU_SECRET_KEY
  }), {
    timeout: BAIDU_TOKEN_TIMEOUT,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
  });
  const token = res.data && res.data.access_token;
  if (!token) throw new Error('获取百度访问凭证失败');
  const ttl = Number(res.data.expires_in) || 2592000;
  tokenCache = { token, expiresAt: Date.now() + Math.max(60, ttl - 600) * 1000 };
  return token;
}

// 调用百度的图片处理接口，返回处理后的图片
async function callBaidu(name, buffer) {
  const image = buffer.toString('base64');
  if (image.length > MAX_BASE64_LENGTH) {
    const error = new Error('照片过大，请换一张 8MB 以内的照片');
    error.exposed = true;
    throw error;
  }
  let data = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getBaiduToken(attempt > 0);
    const res = await axios.post(
      BAIDU_IMAGE_API + name + '?access_token=' + encodeURIComponent(token),
      querystring.stringify({ image }),
      {
        timeout: BAIDU_IMAGE_TIMEOUT,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      }
    );
    data = res.data;
    if (!data || !data.error_code) break;
    // 凭证失效时重新获取凭证再试一次
    if (attempt === 0 && /token/i.test(String(data.error_msg || ''))) continue;
    break;
  }
  if (!data || data.error_code || !data.image) {
    const error = new Error('百度图片处理接口返回失败');
    error.detail = data && (data.error_code + ' ' + data.error_msg);
    throw error;
  }
  return Buffer.from(data.image, 'base64');
}

// 根据文件头取图片扩展名
function imageExt(buffer) {
  const mime = imageMime(buffer);
  return mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
}

// 把处理结果存起来，返回可访问的地址：
// 优先上传到存储桶（走 CDN，小程序下载保存快），存储桶未配置或上传失败时存到本服务上传目录
async function saveResult(buffer) {
  const name = 'restore-' + Date.now() + '-' + Math.round(Math.random() * 1e9) + '.' + imageExt(buffer);
  const cosStorage = require('./cosStorage');
  if (cosStorage.isConfigured()) {
    try {
      const saved = await cosStorage.uploadRestoreImage({ buffer, filename: name });
      if (saved && saved.url) return saved.url;
    } catch (error) {
      console.error('修复结果上传存储桶失败，改为保存到本服务:', error.message);
    }
  }
  const day = new Date().toISOString().split('T')[0];
  const dir = path.join(uploadsDir, day);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), buffer);
  return (process.env.HOST || '') + '/uploads/' + day + '/' + name;
}

/**
 * 修复 / 上色一张照片，返回处理后图片的地址。
 * mode：restore 照片修复（腾讯） | color 照片上色（百度） | both 修复+上色（先腾讯修复，再百度上色，兼容历史）
 */
async function restore(options) {
  const url = String((options && options.url) || '').trim();
  const mode = options && options.mode;
  if (!url) throw new Error('请选择要修复的照片');
  if (mode !== 'restore' && mode !== 'color' && mode !== 'both') throw new Error('修复方式无效');
  if (!isModeReady(mode)) throw new Error('RESTORE_PROVIDER_NOT_CONFIGURED');

  let buffer = await loadImageBuffer(url);
  if (mode !== 'color') buffer = await repairByTencent(buffer);
  if (mode !== 'restore') buffer = await callBaidu('colourize', buffer);
  return await saveResult(buffer);
}

module.exports = { isReady, isModeReady, restore };
