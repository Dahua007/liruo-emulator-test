// 诊断福卡/彩蛋触发条件：node scripts/check-egg.js [buddhaId]
const moment = require('moment')
const { initDB, get, getConfig } = require('../config/db')

async function main() {
  await initDB()
  const now = moment()
  console.log('服务器时区偏移(小时):', now.utcOffset() / 60)
  console.log('服务器当前时间:', now.format('YYYY-MM-DD HH:mm:ss dddd'), ' isoWeekday=', now.isoWeekday())

  const wantId = process.argv[2] ? parseInt(process.argv[2]) : null
  const buddhas = wantId
    ? [get('SELECT * FROM buddhas WHERE id = ?', [wantId])]
    : get('SELECT id,name,eggEnabled,eggCycle,eggDate,eggContentType FROM buddhas')
  const list = Array.isArray(buddhas) ? buddhas : [buddhas]

  const cfg = getConfig('chanlinConfig') || {}
  console.log('福卡背景图池数量:', (cfg.fukaBackgrounds || []).length, cfg.fukaBackgrounds || [])
  console.log('幸运数字背景:', cfg.luckyNumberBg)
  console.log('=== 各神佛彩蛋判定 ===')
  list.filter(Boolean).forEach((b) => {
    let should = false
    if (b.eggCycle === 'week') should = now.isoWeekday() === parseInt(b.eggDate)
    else if (b.eggCycle === 'month') should = now.date() === parseInt(b.eggDate)
    else if (b.eggCycle === 'year') {
      const [m, d] = String(b.eggDate).split('-').map(Number)
      should = now.month() + 1 === m && now.date() === d
    }
    const today = now.format('YYYY-MM-DD')
    const exist = get('SELECT id FROM user_fukas WHERE userId IS NOT NULL AND buddhaId = ? AND date = ? LIMIT 1', [b.id, today])
    console.log(
      `[id=${b.id}] ${b.name} 开关=${b.eggEnabled} 周期=${b.eggCycle} 时间=${b.eggDate} 类型=${b.eggContentType} | 今日时间命中=${should} 今日已出记录=${exist ? exist.id : '无'}`
    )
  })

  console.log('=== 今日全部 user_fukas ===')
  console.log(get("SELECT id,userId,buddhaId,type,date FROM user_fukas WHERE date = ?", [now.format('YYYY-MM-DD')]))
  process.exit(0)
}
main().catch((e) => { console.error(e); process.exit(1) })
