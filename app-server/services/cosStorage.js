// 腾讯云 COS 对象存储：把文件上传到存储桶，返回可公开访问的地址
// 需要在 .env 中配置：COS_SECRET_ID、COS_SECRET_KEY、COS_BUCKET、COS_REGION
// COS_DOMAIN 为存储桶的访问域名（不配置时使用 https://img.linshan.xyz）
const COS = require('cos-nodejs-sdk-v5');

// 对象存放的目录
const DIR = 'zhumian';
// 首页卡片背景图存放的目录
const IMAGE_DIR = 'new_liruo';
// 各音频格式对应的内容类型
const MIME = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  aac: 'audio/aac',
  flac: 'audio/flac'
};
// 各图片格式对应的内容类型
const IMAGE_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
};

let cos = null;

// 存储桶参数是否已配置
function isConfigured() {
  return !!(process.env.COS_SECRET_ID && process.env.COS_SECRET_KEY && process.env.COS_BUCKET && process.env.COS_REGION);
}

// 存储桶的访问域名（不带结尾斜杠）
function domain() {
  return String(process.env.COS_DOMAIN || 'https://img.linshan.xyz').replace(/\/+$/, '');
}

// 取扩展名（小写、不带点）
function extOf(filename) {
  const m = /\.([a-z0-9]+)$/i.exec(String(filename || ''));
  return m ? m[1].toLowerCase() : '';
}

// 取音频扩展名，不是可识别的音频格式时返回空
function audioExt(filename) {
  const ext = extOf(filename);
  return Object.prototype.hasOwnProperty.call(MIME, ext) ? ext : '';
}

// 取图片扩展名，不是可识别的图片格式时返回空
function imageExt(filename) {
  const ext = extOf(filename);
  return Object.prototype.hasOwnProperty.call(IMAGE_MIME, ext) ? ext : '';
}

// 生成存储桶里的文件名：目录/时间戳-随机数.扩展名
function objectKey(dir, ext) {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${dir}/${Date.now()}-${rand}.${ext}`;
}

// 检查存储桶参数并创建客户端，未配置时抛出带有 message 的错误
function ensureClient() {
  if (!isConfigured()) {
    throw new Error('存储桶未配置，请在服务器 .env 中填写 COS_SECRET_ID、COS_SECRET_KEY、COS_BUCKET、COS_REGION 后重启服务');
  }
  if (!cos) {
    cos = new COS({ SecretId: process.env.COS_SECRET_ID, SecretKey: process.env.COS_SECRET_KEY });
  }
}

// 把文件写入存储桶，成功时返回可公开访问的地址
function putObject(dir, buffer, ext, mimeTable) {
  const key = objectKey(dir, ext);
  return new Promise((resolve, reject) => {
    cos.putObject({
      Bucket: process.env.COS_BUCKET,
      Region: process.env.COS_REGION,
      Key: key,
      Body: buffer,
      ContentLength: buffer.length,
      ContentType: mimeTable[ext]
    }, (err) => {
      if (err) {
        console.error('文件上传到存储桶失败:', err && (err.message || err.code || err));
        reject(new Error('文件上传到存储桶失败'));
        return;
      }
      resolve({ url: `${domain()}/${key}`, key });
    });
  });
}

// 上传音频：{ buffer, filename } → { url }；失败时抛出带有 message 的错误
function uploadAudio({ buffer, filename }) {
  const ext = audioExt(filename);
  if (!ext) {
    return Promise.reject(new Error('只支持 MP3、M4A、WAV、OGG、AAC、FLAC 格式的音频'));
  }
  if (!buffer || !buffer.length) {
    return Promise.reject(new Error('音频文件为空'));
  }
  try {
    ensureClient();
  } catch (error) {
    return Promise.reject(error);
  }
  return putObject(DIR, buffer, ext, MIME);
}

// 上传图片到 new_liruo 目录：{ buffer, filename } → { url }；失败时抛出带有 message 的错误
function uploadImage({ buffer, filename }) {
  return uploadImageTo(IMAGE_DIR, { buffer, filename });
}

// 上传福卡图片到存储桶 fuka 目录（后台「福卡配置」批量上传使用）
function uploadFukaImage({ buffer, filename }) {
  return uploadImageTo('fuka', { buffer, filename });
}

// 上传老照片修复结果到存储桶 restore 目录（结果图走 CDN，小程序下载保存更快）
function uploadRestoreImage({ buffer, filename }) {
  return uploadImageTo('restore', { buffer, filename });
}

// 上传图片到指定目录的通用实现
function uploadImageTo(dir, { buffer, filename }) {
  const ext = imageExt(filename);
  if (!ext) {
    return Promise.reject(new Error('只支持 PNG、JPG、WEBP、GIF 格式的图片'));
  }
  if (!buffer || !buffer.length) {
    return Promise.reject(new Error('图片文件为空'));
  }
  try {
    ensureClient();
  } catch (error) {
    return Promise.reject(error);
  }
  return putObject(dir, buffer, ext, IMAGE_MIME);
}

module.exports = { isConfigured, audioExt, imageExt, uploadAudio, uploadImage, uploadFukaImage, uploadRestoreImage };
