const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const axios = require('axios');
let mammoth = null;
try {
  mammoth = require('mammoth');
} catch (e) {
  console.warn('mammoth 未安装，Word文件无法解析');
}
const { query, get } = require('../config/db');
const { auth } = require('../middleware/auth');

// 获取古籍分类列表（公开）
router.get('/bookCategories', async (req, res) => {
  const categories = query('SELECT id, name, sort FROM book_categories WHERE status = 1 ORDER BY sort ASC, id ASC');
  
  res.json({ code: 200, data: categories });
});

// 获取经书列表
router.get('/books', auth, async (req, res) => {
  const { categoryId } = req.query;
  let sql = 'SELECT id, title, cover, author, categoryId, fileType FROM books WHERE status = 1';
  let params = [];
  
  if (categoryId) {
    sql += ' AND categoryId = ?';
    params.push(parseInt(categoryId));
  }
  
  sql += ' ORDER BY id ASC';
  
  const books = query(sql, params);
  
  res.json({ code: 200, data: books });
});

// 获取经书详情
router.get('/books/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id);
  const book = get('SELECT * FROM books WHERE id = ? AND status = 1', [id]);
  
  if (!book) {
    return res.status(404).json({ code: 404, message: '经书不存在' });
  }
  
  // 如果是TXT文件，读取文件内容放到content字段
  if (book.fileUrl && book.fileType === 'txt') {
    try {
      // 先尝试读本地文件
      const filePath = getLocalFilePath(book.fileUrl);
      if (filePath && fs.existsSync(filePath)) {
        book.content = fs.readFileSync(filePath, 'utf-8');
      } else {
        // 本地没有，尝试远程下载
        console.log('本地TXT文件不存在，尝试远程下载:', book.fileUrl);
        const response = await axios.get(book.fileUrl, { 
          responseType: 'text',
          timeout: 10000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
          }
        });
        if (response.status === 200) {
          book.content = response.data || '';
        }
      }
    } catch (e) {
      console.error('读取TXT文件失败:', e.message);
    }
  }
  
  // 如果是Word文件，解析内容放到content字段
  if (book.fileUrl && book.fileType === 'word' && mammoth) {
    try {
      // 先尝试读本地文件
      const filePath = getLocalFilePath(book.fileUrl);
      console.log('Word文件URL:', book.fileUrl);
      console.log('Word文件本地路径:', filePath);
      console.log('文件是否存在:', filePath ? fs.existsSync(filePath) : false);
      
      if (filePath && fs.existsSync(filePath)) {
        const result = await mammoth.extractRawText({ path: filePath });
        book.content = result.value || '';
      } else {
        // 本地没有，尝试远程下载
        console.log('本地Word文件不存在，尝试远程下载:', book.fileUrl);
        const response = await axios.get(book.fileUrl, { 
          responseType: 'arraybuffer',
          timeout: 10000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
          }
        });
        if (response.status === 200 && response.data) {
          const buffer = Buffer.from(response.data);
          // 检查是不是zip文件（docx本质是zip）
          if (buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b) {
            const result = await mammoth.extractRawText({ buffer: buffer });
            book.content = result.value || '';
          } else {
            console.error('下载的文件不是有效的Word文件，前4字节:', buffer.slice(0, 4).toString('hex'));
            console.error('文件大小:', buffer.length);
          }
        }
      }
    } catch (e) {
      console.error('解析Word文件失败:', e.message);
    }
  }
  
  res.json({ code: 200, data: book });
});

// 判断是否是本地文件
function isLocalFile(fileUrl) {
  if (!fileUrl) return false;
  // 只要包含 /uploads/ 就是我们自己上传的本地文件
  return fileUrl.includes('/uploads/');
}

// 从fileUrl提取本地文件路径
function getLocalFilePath(fileUrl) {
  if (!fileUrl) return null;
  // 从 /uploads/ 后面截取相对路径
  const uploadsIndex = fileUrl.indexOf('/uploads/');
  if (uploadsIndex === -1) return null;
  const relativePath = fileUrl.substring(uploadsIndex + '/uploads/'.length);
  return path.join(__dirname, '../uploads', relativePath);
}

// 获取音乐列表
router.get('/musics', auth, async (req, res) => {
  const musics = query('SELECT id, title, cover, url, artist, duration FROM musics WHERE status = 1 ORDER BY id ASC');
  
  res.json({ code: 200, data: musics });
});

// 获取每日推荐列表（公开接口）
router.get('/recommends', async (req, res) => {
  const now = new Date().toISOString();
  const allRecommends = query('SELECT * FROM daily_recommend WHERE status = 1 ORDER BY sort ASC');
  
  const recommends = allRecommends.filter(r => {
    // 未设置上线时间默认已上线
    if (r.onlineTime && new Date(r.onlineTime) > new Date(now)) return false;
    // 未设置下线时间默认不下线
    if (r.offlineTime && new Date(r.offlineTime) < new Date(now)) return false;
    return true;
  }).slice(0, 12);
  
  res.json({ code: 200, data: recommends });
});

// 获取每日推荐详情（公开接口）
router.get('/recommends/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const recommend = get('SELECT * FROM daily_recommend WHERE id = ? AND status = 1', [id]);
  
  if (!recommend) {
    return res.json({ code: 404, message: '文章不存在' });
  }
  
  res.json({ code: 200, data: recommend });
});

module.exports = router;
