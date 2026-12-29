const express = require('express');
const router = express.Router();
const meditationSounds = require('../services/meditationSounds');

// 安寝页的音效列表（公开接口）：启用中的标签与音效
router.get('/sounds', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.json({ code: 200, data: { groups: meditationSounds.publicList() } });
});

module.exports = router;
