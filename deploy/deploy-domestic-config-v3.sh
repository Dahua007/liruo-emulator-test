#!/usr/bin/env bash
# 国内服务器部署 config 接口 v2（公开配置新增 signText + releaseConfig 只读字段）
# 备份 routes/config.js -> 下载 deploy/config-domestic-v2.js 覆盖 -> pm2 restart
# -> 轮询验证 config/home 200 且 config/app 含 signText/releaseConfig，失败自动回滚。
set -u

PROJECT_DIR="${PROJECT_DIR:-/www/wwwroot/chanlin/server}"
API_BASE="${API_BASE:-https://api.linshan.xyz/api}"
PM2_BIN="${PM2_BIN:-pm2}"
PM2_NAME="${PM2_NAME:-chanlin-server}"
REPO_PATH="deploy/config-domestic-v2.js"
TARGET="$PROJECT_DIR/routes/config.js"
TS="$(date +%Y%m%d%H%M%S)"
BACKUP_DIR="$PROJECT_DIR/backup-domestic-config-v2-$TS"
TMP_FILE="$(mktemp /tmp/config-domestic-v2.XXXXXX.js)"
trap 'rm -f "$TMP_FILE"' EXIT

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

rollback() {
  log "X 部署失败，开始自动回滚..."
  if [ -f "$BACKUP_DIR/config.js" ]; then
    cp -f "$BACKUP_DIR/config.js" "$TARGET" && log "已恢复备份 routes/config.js"
  fi
  "$PM2_BIN" restart "$PM2_NAME" >/dev/null 2>&1 || true
  for i in $(seq 1 20); do
    code="$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$API_BASE/config/home" || echo 000)"
    if [ "$code" = "200" ]; then
      log "回滚完成，config/home 已恢复 200"
      return 0
    fi
    sleep 3
  done
  log "X 回滚后 config/home 仍未恢复 200，请立即人工检查 pm2 logs $PM2_NAME"
  return 1
}

log "=== 国内 config 接口 v2 部署（signText + releaseConfig）==="
if [ ! -f "$TARGET" ]; then
  log "X 未找到 $TARGET，未做任何改动"
  exit 1
fi

# 1. 下载新版 config.js（多镜像重试 + 标记校验，未通过不改动）
DOWNLOADED=0
for M in cdn.jsdelivr.net fastly.jsdelivr.net gcore.jsdelivr.net testingcf.jsdelivr.net; do
  log "尝试镜像 $M ..."
  if curl -fsSL -m 30 "https://$M/gh/Dahua007/liruo-emulator-test@main/$REPO_PATH" -o "$TMP_FILE" \
     && grep -q "signText" "$TMP_FILE" \
     && grep -q "releaseConfig" "$TMP_FILE" \
     && grep -q "router.get('/app'" "$TMP_FILE"; then
    DOWNLOADED=1
    break
  fi
done
if [ "$DOWNLOADED" != "1" ]; then
  log "X config-domestic-v2.js 下载失败或标记校验不通过，未做任何改动"
  log "  请确认仓库已临时改 Public 且 jsDelivr 缓存已刷新后重试"
  exit 1
fi
if command -v node >/dev/null 2>&1; then
  if ! node --check "$TMP_FILE"; then
    log "X 下载的 config-domestic-v2.js 语法校验不通过，未做任何改动"
    exit 1
  fi
  log "下载与语法校验通过（$(wc -c < "$TMP_FILE") 字节）"
fi

# 2. 备份并覆盖
mkdir -p "$BACKUP_DIR" || { log "X 无法创建备份目录，未做任何改动"; exit 1; }
cp -f "$TARGET" "$BACKUP_DIR/config.js" || { log "X 备份失败，未做任何改动"; exit 1; }
log "已备份 routes/config.js 到 $BACKUP_DIR/config.js"
cp -f "$TMP_FILE" "$TARGET" || { log "X 覆盖失败"; rollback; exit 1; }
log "已覆盖 routes/config.js"

# 3. 重启服务
if ! "$PM2_BIN" restart "$PM2_NAME"; then
  log "X pm2 restart $PM2_NAME 失败"
  rollback
  exit 1
fi

# 4. 轮询验证（最多约 60 秒）：config/home 200 且 config/app 含两字段
OK=0
for i in $(seq 1 20); do
  home_code="$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$API_BASE/config/home" || echo 000)"
  app_body="$(curl -s -m 10 "$API_BASE/config/app" || echo '')"
  if [ "$home_code" = "200" ] \
     && printf '%s' "$app_body" | grep -q '"signText"' \
     && printf '%s' "$app_body" | grep -q '"releaseConfig"'; then
    OK=1
    log "验证通过：config/home 200，config/app 含 signText + releaseConfig"
    break
  fi
  log "等待服务就绪（第 $i 次，config/home=$home_code）..."
  sleep 3
done
if [ "$OK" != "1" ]; then
  rollback
  exit 1
fi

log "=== 部署成功 ==="
log "备份保留在 $BACKUP_DIR，确认小程序正常后可手动删除"
log "记得把 GitHub 仓库改回 Private；东京配置同步将在 10 分钟内自动拉到 signText + 释归生灵"
exit 0
