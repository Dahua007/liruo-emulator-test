const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { auth, commonAuth } = require('../middleware/auth');
const { checkImageContent, checkTextContent } = require('../utils/security');
const { run, query } = require('../config/db');

// 确保上传目录存在
const uploadDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// 配置multer存储
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    const today = new Date().toISOString().split('T')[0];
    const dayDir = path.join(uploadDir, today);
    if (!fs.existsSync(dayDir)) {
      fs.mkdirSync(dayDir, { recursive: true });
    }
    cb(null, dayDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const ext = path.extname(file.originalname);
    cb(null, uniqueSuffix + ext);
  }
});

// 文件过滤
const fileFilter = (req, file, cb) => {
  // 允许的扩展名
  const allowedExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'mp4', 'mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'pdf', 'doc', 'docx', 'txt'];
  const extname = path.extname(file.originalname).toLowerCase().replace('.', '');
  
  // 只要扩展名在允许列表里就通过，不严格校验mimetype（不同浏览器mimetype可能不一样）
  if (allowedExts.includes(extname)) {
    return cb(null, true);
  } else {
    cb(new Error('不支持的文件格式'));
  }
};

const upload = multer({
  storage: storage,
  limits: {
    fileSize: 50 * 1024 * 1024 // 50MB
  },
  fileFilter: fileFilter
});

// 上传图片自动压缩：超过 300KB 的 jpg / png / webp 缩到长边 1600px 以内并重编码（jpeg、webp 质量 85，png 保留透明通道），
// 直接覆盖原文件。依赖 sharp；服务器未安装时自动跳过，不影响上传
let sharp = null;
try { sharp = require('sharp'); } catch (e) { sharp = null; }

async function compressImage(file) {
  if (!sharp || !file || !file.mimetype || !/^image\/(jpeg|png|webp)$/.test(file.mimetype)) return;
  try {
    const input = fs.readFileSync(file.path);
    if (input.length <= 300 * 1024) return;
    // 长边超过 1600px 的先缩到 1600px 以内；未超过的只做重编码
    const pipeline = sharp(input).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true });
    let output;
    if (file.mimetype === 'image/png') output = await pipeline.png({ compressionLevel: 9, palette: true, quality: 90 }).toBuffer();
    else if (file.mimetype === 'image/webp') output = await pipeline.webp({ quality: 85 }).toBuffer();
    else output = await pipeline.jpeg({ quality: 85 }).toBuffer();
    if (output.length < input.length) {
      fs.writeFileSync(file.path, output);
      file.size = output.length;
    }
  } catch (e) {
    console.error('上传图片压缩失败（不影响上传）:', e.message);
  }
}

// 单文件上传
router.post('/single', commonAuth, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.json({ code: 400, message: '请选择要上传的文件' });
    }
    
    // 图片内容安全检测
    if (req.file.mimetype.startsWith('image/')) {
      const imageBuffer = fs.readFileSync(req.file.path);
      const securityCheck = await checkImageContent(imageBuffer);
      if (!securityCheck.pass) {
        // 删除违规文件
        fs.unlinkSync(req.file.path);
        return res.json({ code: 400, message: securityCheck.message });
      }
    }
    // 大图自动压缩（内容安全检测通过后再压缩，不改变检测结果）
    await compressImage(req.file);
    
    // 返回文件URL
    const relativePath = path.relative(uploadDir, req.file.path).replace(/\\/g, '/');
    const fileUrl = `${process.env.HOST}/uploads/${relativePath}`;
    
    res.json({
      code: 200,
      message: '上传成功',
      data: {
        url: fileUrl,
        filename: req.file.filename,
        size: req.file.size,
        mimetype: req.file.mimetype
      }
    });
  } catch (error) {
    console.error('上传失败:', error);
    res.status(500).json({ code: 500, message: error.message || '上传失败' });
  }
});

// 多文件上传
router.post('/multiple', commonAuth, upload.array('files', 9), async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.json({ code: 400, message: '请选择要上传的文件' });
    }
    
    const urls = [];
    for (const file of req.files) {
      // 图片内容安全检测
      if (file.mimetype.startsWith('image/')) {
        const imageBuffer = fs.readFileSync(file.path);
        const securityCheck = await checkImageContent(imageBuffer);
        if (!securityCheck.pass) {
          fs.unlinkSync(file.path);
          continue;
        }
        // 大图自动压缩（内容安全检测通过后再压缩）
        await compressImage(file);
      }
      
      const relativePath = path.relative(uploadDir, file.path).replace(/\\/g, '/');
      const fileUrl = `${process.env.HOST}/uploads/${relativePath}`;
      urls.push({
        url: fileUrl,
        filename: file.filename,
        size: file.size,
        mimetype: file.mimetype
      });
    }
    
    res.json({
      code: 200,
      message: '上传成功',
      data: urls
    });
  } catch (error) {
    console.error('上传失败:', error);
    res.status(500).json({ code: 500, message: error.message || '上传失败' });
  }
});

// 意见反馈
router.post('/feedback', auth, async (req, res) => {
  const { content, images, contact } = req.body;
  
  if (!content || content.trim().length === 0) {
    return res.json({ code: 400, message: '请输入反馈内容' });
  }
  
  if (content.length > 300) {
    return res.json({ code: 400, message: '反馈内容不能超过300字' });
  }
  
  // 内容安全检测
  const securityCheck = await checkTextContent(content, { userId: req.user.id, scene: 3 });
  if (!securityCheck.pass) {
    return res.json({ code: 400, message: securityCheck.message });
  }
  
  const now = new Date().toISOString();
  run(`
    INSERT INTO feedbacks (userId, nickname, content, images, contact, createTime, status)
    VALUES (?, ?, ?, ?, ?, ?, 0)
  `, [req.user.id, req.user.nickname, content, JSON.stringify(images || []), contact || '', now]);
  
  res.json({ code: 200, message: '反馈提交成功，感谢您的建议' });
});

// 获取反馈历史
router.get('/feedback/list', auth, async (req, res) => {
  const feedbacks = query(`
    SELECT * FROM feedbacks 
    WHERE userId = ? 
    ORDER BY createTime DESC
  `, [req.user.id]);
  
  // 解析images字段
  const result = feedbacks.map(f => ({
    ...f,
    images: f.images ? JSON.parse(f.images) : [],
    status: !!f.status
  }));
  
  res.json({ code: 200, data: result });
});

module.exports = router;