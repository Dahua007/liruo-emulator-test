// 批量导入安寝音效：把本地文件夹里的音频上传到存储桶，并加入管理后台「安寝」的音效配置
// 用法（在服务端执行，服务保持运行）：
//   node scripts/import-meditation-sounds.js /path/to/音频文件夹
//   管理员账号、密码可用环境变量 ADMIN_USER、ADMIN_PASS 传入，不传则运行后输入
// 说明：只导入文件夹第一层的 MP3、M4A、WAV、OGG、AAC、FLAC；已导入过的文件会跳过，可重复执行
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const API = process.env.IMPORT_API || `http://127.0.0.1:${process.env.PORT || 3000}/api`;
const EXT_RE = /\.(mp3|m4a|wav|ogg|aac|flac)$/i;

// Moodist 音效的文件名（不含扩展名）对应的音效名称与标签
const MOODIST_NAMES = {
  'nature__river': ['溪流', 'nature'],
  'nature__waves': ['海浪', 'nature'],
  'nature__campfire': ['篝火', 'nature'],
  'nature__wind-in-trees': ['林间风声', 'nature'],
  'nature__jungle': ['丛林', 'nature'],
  'nature__howling-wind': ['呼啸寒风', 'nature'],
  'nature__walk-in-snow': ['踏雪', 'nature'],
  'nature__waterfall': ['瀑布', 'nature'],
  'nature__droplets': ['水滴', 'nature'],
  'rain__light-rain': ['小雨', 'nature'],
  'rain__rain-on-tent': ['帐篷雨声', 'nature'],
  'rain__rain-on-window': ['窗外雨声', 'nature'],
  'rain__heavy-rain': ['大雨', 'nature'],
  'animals__crickets': ['虫鸣', 'nature'],
  'animals__frog': ['蛙鸣', 'nature'],
  'animals__birds': ['鸟鸣', 'nature'],
  'things__singing-bowl': ['颂钵', 'chant'],
  'things__wind-chimes': ['风铃', 'chant'],
  'places__temple': ['寺院', 'chant'],
  'urban__fireworks': ['烟花', 'festival']
};

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); }));
}

async function call(url, options) {
  const res = await fetch(API + url, options);
  return res.json();
}

async function main() {
  const dir = process.argv[2];
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.log('用法: node scripts/import-meditation-sounds.js /path/to/音频文件夹');
    return;
  }
  const username = process.env.ADMIN_USER || await ask('管理员账号: ');
  const password = process.env.ADMIN_PASS || await ask('管理员密码: ');

  const login = await call('/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  if (login.code !== 200 || !login.data || !login.data.token) {
    console.log('管理员登录失败:', login.message || '未知原因');
    return;
  }
  const headers = { Authorization: 'Bearer ' + login.data.token };

  const loaded = await call('/admin/meditation-sounds', { headers });
  if (loaded.code !== 200 || !loaded.data || !Array.isArray(loaded.data.groups)) {
    console.log('读取安寝音效配置失败:', loaded.message || '未知原因（请确认已更新服务端代码并重启）');
    return;
  }
  const groups = loaded.data.groups;
  if (!groups.length) {
    console.log('安寝音效配置里还没有标签，请先在管理后台「安寝」中添加标签');
    return;
  }

  const files = fs.readdirSync(dir).filter((f) => EXT_RE.test(f)).sort();
  if (!files.length) {
    console.log('文件夹里没有可导入的音频（MP3、M4A、WAV、OGG、AAC、FLAC）:', dir);
    return;
  }

  // 已导入过的文件（按文件名判断）不再重复导入
  const imported = {};
  groups.forEach((g) => (g.sounds || []).forEach((s) => { if (s.file) imported[s.file] = true; }));

  let ok = 0, skipped = 0, failed = 0;
  for (const file of files) {
    if (imported[file]) {
      skipped++;
      continue;
    }
    const base = file.replace(EXT_RE, '');
    const known = MOODIST_NAMES[base];
    const group = groups.find((g) => g.key === (known ? known[1] : '')) || groups[0];
    const name = known ? known[0] : base;
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(path.join(dir, file))]), file);
    let uploaded;
    try {
      uploaded = await call('/admin/meditation-sounds/upload', { method: 'POST', headers, body: form });
    } catch (e) {
      uploaded = { message: e.message };
    }
    if (uploaded.code !== 200 || !uploaded.data || !uploaded.data.url) {
      failed++;
      console.log(`上传失败 ${file}: ${uploaded.message || '未知原因'}`);
      continue;
    }
    const now = Date.now().toString(36);
    group.sounds = group.sounds || [];
    group.sounds.push({
      id: 's_' + now + Math.random().toString(36).slice(2, 8),
      name,
      url: uploaded.data.url,
      // 默认仅会员可用，可在管理后台改为免费
      free: false,
      enabled: true,
      file
    });
    console.log(`已上传 ${file} → 「${group.name}」${name}`);
    ok++;
  }

  const saved = await call('/admin/meditation-sounds', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
    body: JSON.stringify({ groups })
  });
  if (saved.code !== 200) {
    console.log('保存安寝音效配置失败:', saved.message || '未知原因');
    return;
  }
  console.log(`导入完成：新增 ${ok} 个，跳过 ${skipped} 个，失败 ${failed} 个。请在管理后台「安寝」中核对。`);
}

main().catch((e) => { console.log('导入出错:', e.message); process.exit(1); });
