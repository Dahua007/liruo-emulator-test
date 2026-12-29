// 安寝音效配置：小程序「安寝」页的音效分类（标签）与每个标签下的音效
// 配置保存在 config 表的 meditationSoundConfig：{ groups: [{ key, name, sounds: [{ id, name, url, free, enabled, file }] }] }
const { getConfig, setConfig } = require('../config/db');

const CONFIG_KEY = 'meditationSoundConfig';
// 未保存过配置时的默认内容：三个标签，暂无音效
const DEFAULT_GROUPS = [
  { key: 'nature', name: '自然', sounds: [] },
  { key: 'chant', name: '梵音', sounds: [] },
  { key: 'festival', name: '节日', sounds: [] }
];
const GROUP_NAME_MAX = 8;
const SOUND_NAME_MAX = 10;
const FILE_NAME_MAX = 100;
const GROUP_MAX = 20;
const SOUND_MAX = 50;
const URL_MAX = 500;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

// 生成不重复的标识
function newId(prefix) {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function text(v) {
  return typeof v === 'string' ? v.trim() : '';
}

// 读取已保存的配置；没有保存过或内容损坏时返回默认内容
function getGroups() {
  const saved = getConfig(CONFIG_KEY);
  if (!saved || !Array.isArray(saved.groups)) {
    return JSON.parse(JSON.stringify(DEFAULT_GROUPS));
  }
  const normalized = normalize({ groups: saved.groups });
  // 已保存的内容不合法时（不应出现）也退回默认内容
  return normalized.error ? JSON.parse(JSON.stringify(DEFAULT_GROUPS)) : normalized.groups;
}

// 校验并整理后台提交的配置，返回 { groups } 或 { error }
function normalize(body) {
  if (!body || !Array.isArray(body.groups)) return { error: '配置内容不正确' };
  if (body.groups.length > GROUP_MAX) return { error: `标签不能超过 ${GROUP_MAX} 个` };
  const groups = [];
  const usedIds = {};
  for (let i = 0; i < body.groups.length; i++) {
    const g = body.groups[i] || {};
    const name = text(g.name);
    const label = name || `第 ${i + 1} 个标签`;
    if (!name) return { error: `第 ${i + 1} 个标签的名称不能为空` };
    if (name.length > GROUP_NAME_MAX) return { error: `「${name}」的标签名称不超过 ${GROUP_NAME_MAX} 个字` };
    if (groups.some((x) => x.name === name)) return { error: `标签名称「${name}」重复了，请修改其中一个` };
    const sounds = Array.isArray(g.sounds) ? g.sounds : [];
    if (sounds.length > SOUND_MAX) return { error: `「${name}」下的音效不能超过 ${SOUND_MAX} 个` };
    const list = [];
    for (const item of sounds) {
      const s = item || {};
      const soundName = text(s.name);
      const url = text(s.url);
      if (!soundName) return { error: `「${name}」下有音效没有填写名称` };
      if (soundName.length > SOUND_NAME_MAX) return { error: `「${name}」下音效「${soundName}」的名称不超过 ${SOUND_NAME_MAX} 个字` };
      if (!url) return { error: `音效「${soundName}」还没有上传音频文件` };
      if (!/^https?:\/\/\S+$/i.test(url) || url.length > URL_MAX) return { error: `音效「${soundName}」的音频地址不正确，请重新上传` };
      let id = typeof s.id === 'string' && ID_RE.test(s.id) ? s.id : '';
      // 标识缺失或重复时重新生成，保证每个音效的标识唯一
      if (!id || usedIds[id]) id = newId('s_');
      usedIds[id] = true;
      list.push({
        id,
        name: soundName,
        url,
        free: !!s.free,
        enabled: s.enabled !== false,
        file: text(s.file).slice(0, FILE_NAME_MAX)
      });
    }
    let key = typeof g.key === 'string' && ID_RE.test(g.key) ? g.key : '';
    if (!key || groups.some((x) => x.key === key)) key = newId('g_');
    groups.push({ key, name, sounds: list });
  }
  return { groups };
}

// 后台保存配置
function save(body) {
  const normalized = normalize(body);
  if (normalized.error) return normalized;
  setConfig(CONFIG_KEY, { groups: normalized.groups });
  return { groups: normalized.groups };
}

// 给小程序的内容：只返回启用状态的音效，不返回原始文件名
function publicList() {
  return getGroups().map((g) => ({
    key: g.key,
    name: g.name,
    sounds: g.sounds
      .filter((s) => s.enabled !== false)
      .map((s) => ({ id: s.id, name: s.name, url: s.url, free: !!s.free }))
  }));
}

module.exports = { CONFIG_KEY, DEFAULT_GROUPS, getGroups, normalize, save, publicList, newId };
