#!/bin/bash
# 东京 App 服务配置同步更新 v3（在【东京服务器】上执行，可重复执行/幂等）
# 背景：东京 /api/config/home 的 signLine=null、释归生灵为空——旧同步脚本
#   未覆盖 signText（homeConfig.signText）与 releaseConfig。本版 sync-config.js
#   新增：从国内 /api/config/app 同步 signText 完整配置 + releaseConfig
#   （dailyLimit+animals）；国内旧版无这两字段时不报错、保留旧值，并用
#   /api/config/home 的 signLine 兜底合成今日文案（国内部署新版后自动切完整配置）。
# 作用：
#   1. 从 jsDelivr 多镜像下载新版 scripts/sync-config.js 到东京 server/scripts/
#      （校验新版标记，防镜像缓存返回旧版；下载失败不做任何改动）
#   2. 重装 cron 包装脚本 sync-config-cron.sh（pm2 进程名 chanlin-app；
#      先 --check 比对，无变化不动服务，有变化才 pm2 stop -> 写盘 -> pm2 start，
#      因为服务是 sql.js 内存库，运行中改 DB 文件会被覆盖）
#   3. 手动跑一次全量同步并验证 signLine / releaseConfig
#   4. 装 crontab 每 10 分钟执行（幂等，不重复添加），日志 /var/log/liruo-sync.log
# 设计见 release/东京配置同步设计.md；国内 api.linshan.xyz 是唯一后台，单向拉取。

SERVER_DIR=${SERVER_DIR:-/www/wwwroot/chanlin-app/server}
SCRIPTS_DIR="$SERVER_DIR/scripts"
LOG_FILE=/var/log/liruo-sync.log
REPO_PATH="Dahua007/liruo-emulator-test@main/app-server/scripts/sync-config.js"
APP_NAME=chanlin-app

echo "=== 东京配置同步更新 v3（signText + releaseConfig）==="
if [ ! -d "$SERVER_DIR" ]; then
  echo "✗ 找不到服务目录 $SERVER_DIR，请确认东京 App 服务路径后改本脚本 SERVER_DIR"
  exit 1
fi
mkdir -p "$SCRIPTS_DIR"
touch "$LOG_FILE" 2>/dev/null || LOG_FILE="$SERVER_DIR/liruo-sync.log"

# 1) 下载 sync-config.js（先清 jsDelivr 缓存，再逐个镜像尝试）
#    教训：临时文件必须带 .js 扩展名——node --check 对无扩展名文件会按
#    非 JS 处理而误报语法错误（sync-config.sh 初版踩过，v2 起修正）。
curl -fsS -m 15 "https://purge.jsdelivr.net/gh/$REPO_PATH" >/dev/null 2>&1 || true
TMP_FILE=$(mktemp /tmp/sync-config-XXXXXX.js)
DOWNLOADED=""
for MIRROR in cdn.jsdelivr.net fastly.jsdelivr.net gcore.jsdelivr.net testingcf.jsdelivr.net; do
  echo "尝试镜像 $MIRROR ..."
  # 同时校验标题与 v3 新版标记（releaseConfig 同步日志文案），
  # 镜像返回旧版缓存时视为失败、继续试下一个，绝不把旧版当新版装上。
  if curl -fsSL -m 30 "https://$MIRROR/gh/$REPO_PATH" -o "$TMP_FILE" \
     && [ -s "$TMP_FILE" ] \
     && grep -q "东京 App 服务配置同步" "$TMP_FILE" \
     && grep -q "releaseConfig 已同步" "$TMP_FILE" \
     && grep -q "signLine" "$TMP_FILE"; then
    DOWNLOADED="$MIRROR"
    break
  fi
done
if [ -z "$DOWNLOADED" ]; then
  echo "✗ sync-config.js 下载失败或镜像仍是旧版（无 v3 标记），未做任何改动"
  echo "  请确认新版已推送 GitHub 且 jsDelivr 缓存已刷新后重试"
  rm -f "$TMP_FILE"
  exit 1
fi
if command -v node >/dev/null 2>&1 && ! node --check "$TMP_FILE" 2>/dev/null; then
  echo "✗ 下载的 sync-config.js 语法校验不通过，未做任何改动"
  rm -f "$TMP_FILE"
  exit 1
fi
if [ -f "$SCRIPTS_DIR/sync-config.js" ]; then
  cp "$SCRIPTS_DIR/sync-config.js" "$SCRIPTS_DIR/sync-config.js.bak-pre-v3"
  echo "✓ 旧版 sync-config.js 已备份 -> $SCRIPTS_DIR/sync-config.js.bak-pre-v3"
fi
mv "$TMP_FILE" "$SCRIPTS_DIR/sync-config.js"
echo "✓ sync-config.js v3 已下载（镜像 $DOWNLOADED）-> $SCRIPTS_DIR/sync-config.js"

# 2) cron 包装脚本：无变化不动服务，有变化才停服写盘再启动
cat > "$SCRIPTS_DIR/sync-config-cron.sh" <<'WRAPPER'
#!/bin/bash
# 东京配置同步 cron 包装（由 deploy/sync-config3.sh 安装，勿手改，改部署脚本）
# 服务是 sql.js 内存库 + 定时落盘：运行中改 chanlin.db 会被进程内旧数据覆盖，
# 所以先 --check 比对，无变化直接退出；有变化才 pm2 stop -> 写盘 -> pm2 start。
export PATH=/usr/local/bin:/usr/bin:/bin:$PATH
SERVER_DIR=${SERVER_DIR:-/www/wwwroot/chanlin-app/server}
APP_NAME=chanlin-app
cd "$SERVER_DIR" || exit 1
NODE=$(command -v node || echo /usr/bin/node)
if [ -x "$SERVER_DIR/node_modules/.bin/pm2" ]; then
  PM2="$SERVER_DIR/node_modules/.bin/pm2"
else
  PM2=$(command -v pm2 || echo pm2)
fi

"$NODE" scripts/sync-config.js --check
if [ $? -ne 10 ]; then
  exit 0
fi

echo "[sync-cron] 配置有变化，停服写盘..."
if "$PM2" describe "$APP_NAME" >/dev/null 2>&1; then
  "$PM2" stop "$APP_NAME"
  "$NODE" scripts/sync-config.js
  SYNC_CODE=$?
  "$PM2" start "$APP_NAME"
  echo "[sync-cron] 已重启 $APP_NAME（sync 退出码 $SYNC_CODE，10=已写盘）"
else
  echo "[sync-cron] 警告: pm2 中找不到 $APP_NAME，直接写盘；若服务以其他方式运行，配置可能被其覆盖，请核对进程名"
  "$NODE" scripts/sync-config.js
fi
exit 0
WRAPPER
chmod +x "$SCRIPTS_DIR/sync-config-cron.sh"
echo "✓ cron 包装脚本已安装（pm2 进程名 $APP_NAME）-> $SCRIPTS_DIR/sync-config-cron.sh"

# 3) 手动跑一次全量同步（走包装脚本：有变化会停服写盘并重启，约数秒）
echo "=== 手动执行一次同步 ==="
bash "$SCRIPTS_DIR/sync-config-cron.sh" 2>&1 | tee -a "$LOG_FILE"

# 4) crontab 每 10 分钟（幂等：先删旧的 liruo-sync 行再加）
CRON_LINE="*/10 * * * * /bin/bash $SCRIPTS_DIR/sync-config-cron.sh >> $LOG_FILE 2>&1 # liruo-sync"
( crontab -l 2>/dev/null | grep -v 'liruo-sync' ; echo "$CRON_LINE" ) | crontab -
echo "✓ crontab 已安装："
crontab -l | grep 'liruo-sync'

# 5) 验证：服务活着、首页 signLine 非空、config/app 带 releaseConfig
sleep 2
echo "=== 验证东京服务 ==="
HOME_JSON=$(curl -s -m 10 "http://127.0.0.1:3000/api/config/home")
echo "$HOME_JSON" | grep -o '"signLine":{[^}]*}' || echo "⚠ signLine 仍为空或接口异常，请看同步日志 $LOG_FILE"
APP_JSON=$(curl -s -m 10 "http://127.0.0.1:3000/api/config/app")
if echo "$APP_JSON" | grep -q '"releaseConfig"'; then
  echo "✓ /api/config/app 已带 releaseConfig 字段"
  echo "$APP_JSON" | grep -o '"releaseConfig":{.*}' | head -c 300; echo
else
  echo "⚠ /api/config/app 尚无 releaseConfig 字段（东京服务代码未更新时正常，"
  echo "  生灵数据已写入本地 DB，App 登录后 /api/release/status 可读；不影响同步本身）"
fi
echo "=== 部署完成 ==="
echo "同步日志: tail -f $LOG_FILE"
echo "手动同步: bash $SCRIPTS_DIR/sync-config-cron.sh"
echo "回滚旧版: cp $SCRIPTS_DIR/sync-config.js.bak-pre-v3 $SCRIPTS_DIR/sync-config.js"
