#!/bin/bash
# 东京 App 服务配置同步部署（在东京服务器上执行，可重复执行/幂等）
# 作用：
#   1. 从 jsDelivr 多镜像下载 scripts/sync-config.js 到东京 server/scripts/
#   2. 安装 cron 包装脚本 sync-config-cron.sh（先 --check 比对，
#      配置无变化不动服务；有变化才 pm2 stop -> 写盘 -> pm2 start，
#      因为服务是 sql.js 内存库，运行中改 DB 文件会被覆盖）
#   3. 手动跑一次全量同步
#   4. 装 crontab 每 10 分钟执行（幂等，不重复添加），日志 /var/log/liruo-sync.log
# 设计见 release/东京配置同步设计.md；国内 api.linshan.xyz 是唯一后台，单向拉取。

SERVER_DIR=${SERVER_DIR:-/www/wwwroot/chanlin-app/server}
SCRIPTS_DIR="$SERVER_DIR/scripts"
LOG_FILE=/var/log/liruo-sync.log
REPO_PATH="Dahua007/liruo-emulator-test@main/app-server/scripts/sync-config.js"

echo "=== 东京配置同步部署 ==="
if [ ! -d "$SERVER_DIR" ]; then
  echo "✗ 找不到服务目录 $SERVER_DIR，请确认东京 App 服务路径后改本脚本 SERVER_DIR"
  exit 1
fi
mkdir -p "$SCRIPTS_DIR"
touch "$LOG_FILE" 2>/dev/null || LOG_FILE="$SERVER_DIR/liruo-sync.log"

# 1) 下载 sync-config.js（先清 jsDelivr 缓存，再逐个镜像尝试）
curl -fsS -m 15 "https://purge.jsdelivr.net/gh/$REPO_PATH" >/dev/null 2>&1 || true
TMP_FILE=$(mktemp /tmp/sync-config-XXXXXX.js)
DOWNLOADED=""
for MIRROR in cdn.jsdelivr.net fastly.jsdelivr.net gcore.jsdelivr.net testingcf.jsdelivr.net; do
  echo "尝试镜像 $MIRROR ..."
  if curl -fsSL -m 30 "https://$MIRROR/gh/$REPO_PATH" -o "$TMP_FILE" \
     && [ -s "$TMP_FILE" ] && grep -q "东京 App 服务配置同步" "$TMP_FILE"; then
    DOWNLOADED="$MIRROR"
    break
  fi
done
if [ -z "$DOWNLOADED" ]; then
  echo "✗ sync-config.js 下载失败（所有镜像），未做任何改动"
  rm -f "$TMP_FILE"
  exit 1
fi
if command -v node >/dev/null 2>&1 && ! node --check "$TMP_FILE" 2>/dev/null; then
  echo "✗ 下载的 sync-config.js 语法校验不通过，未做任何改动"
  rm -f "$TMP_FILE"
  exit 1
fi
mv "$TMP_FILE" "$SCRIPTS_DIR/sync-config.js"
echo "✓ sync-config.js 已下载（镜像 $DOWNLOADED）-> $SCRIPTS_DIR/sync-config.js"

# 2) cron 包装脚本：无变化不动服务，有变化才停服写盘再启动
cat > "$SCRIPTS_DIR/sync-config-cron.sh" <<'WRAPPER'
#!/bin/bash
# 东京配置同步 cron 包装（由 deploy/sync-config.sh 安装，勿手改，改部署脚本）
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
echo "✓ cron 包装脚本已安装 -> $SCRIPTS_DIR/sync-config-cron.sh"

# 3) 手动跑一次全量同步（走包装脚本：有变化会停服写盘并重启，约数秒）
echo "=== 手动执行一次同步 ==="
bash "$SCRIPTS_DIR/sync-config-cron.sh" 2>&1 | tee -a "$LOG_FILE"

# 4) crontab 每 10 分钟（幂等：先删旧的 liruo-sync 行再加）
CRON_LINE="*/10 * * * * /bin/bash $SCRIPTS_DIR/sync-config-cron.sh >> $LOG_FILE 2>&1 # liruo-sync"
( crontab -l 2>/dev/null | grep -v 'liruo-sync' ; echo "$CRON_LINE" ) | crontab -
echo "✓ crontab 已安装："
crontab -l | grep 'liruo-sync'

# 5) 验证服务还活着、配置接口可读
sleep 2
echo "=== 验证东京服务配置接口 ==="
curl -s -m 10 "http://127.0.0.1:3000/api/config/app" | head -c 200
echo
echo "=== 部署完成 ==="
echo "同步日志: tail -f $LOG_FILE"
echo "手动同步: bash $SCRIPTS_DIR/sync-config-cron.sh"
