#!/usr/bin/env bash
# 礼若服务端部署脚本 deploy3（jsDelivr 镜像版）
# 逻辑：备份 -> 下载 9 文件（全成功才覆盖）-> npm install -> pm2 restart
#       -> 轮询等服务起来 -> 5 条冒烟（每条重试 3 次）-> 失败自动回滚
set -u

PROJECT_DIR="/www/wwwroot/chanlin/server"
BASE_URL="https://cdn.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main/deploy"
API_BASE="https://api.linshan.xyz/api"
TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$PROJECT_DIR/backup-$TS"
TMP_DIR="$(mktemp -d /tmp/liruo-deploy.XXXXXX)"

OLD_FILES=("app.js" "package.json" "package-lock.json" "config/db.js" "routes/config.js")
NEW_FILES=("routes/appAuth.js" "services/appAuthSchema.js" "services/googleAuth.js" "services/sms.js")
ALL_FILES=("app.js" "config/db.js" "routes/config.js" "routes/appAuth.js" "services/appAuthSchema.js" "services/googleAuth.js" "services/sms.js" "package.json" "package-lock.json")

log() { echo "[部署] $*"; }

rollback() {
  log "开始自动回滚（备份目录：$BACKUP_DIR）..."
  for f in "${OLD_FILES[@]}"; do
    if [ -f "$BACKUP_DIR/$f" ]; then
      mkdir -p "$PROJECT_DIR/$(dirname "$f")"
      cp -f "$BACKUP_DIR/$f" "$PROJECT_DIR/$f"
      log "已还原 $f"
    fi
  done
  for f in "${NEW_FILES[@]}"; do
    rm -f "$PROJECT_DIR/$f"
    log "已删除新增文件 $f"
  done
  log "重启服务 chanlin-server ..."
  pm2 restart chanlin-server || true
  log "回滚完成，线上已恢复部署前状态。"
}

fail() {
  log "[失败] $*"
  rollback
  rm -rf "$TMP_DIR"
  exit 1
}

# 前置检查
[ -d "$PROJECT_DIR" ] || { log "[失败] 项目目录不存在：$PROJECT_DIR"; exit 1; }
command -v curl >/dev/null 2>&1 || { log "[失败] 缺少 curl"; exit 1; }
command -v pm2 >/dev/null 2>&1 || { log "[失败] 缺少 pm2"; exit 1; }
cd "$PROJECT_DIR" || exit 1

# 1. 备份
log "备份 chanlin.db 和 5 个旧文件到 $BACKUP_DIR ..."
mkdir -p "$BACKUP_DIR"
if [ -f "$PROJECT_DIR/chanlin.db" ]; then
  cp -f "$PROJECT_DIR/chanlin.db" "$BACKUP_DIR/chanlin.db" || { log "[失败] 数据库备份失败"; exit 1; }
  log "已备份 chanlin.db"
else
  log "未找到 chanlin.db，跳过数据库备份（请确认数据库位置）"
fi
for f in "${OLD_FILES[@]}"; do
  if [ -f "$PROJECT_DIR/$f" ]; then
    mkdir -p "$BACKUP_DIR/$(dirname "$f")"
    cp -f "$PROJECT_DIR/$f" "$BACKUP_DIR/$f" || { log "[失败] 备份 $f 失败"; exit 1; }
    log "已备份 $f"
  else
    log "旧文件不存在，跳过备份：$f"
  fi
done

# 2. 下载 9 文件到临时目录（全部成功才覆盖）
log "从 jsDelivr 下载 9 个部署文件..."
for f in "${ALL_FILES[@]}"; do
  mkdir -p "$TMP_DIR/$(dirname "$f")"
  if curl -fsSL --connect-timeout 15 --max-time 120 -o "$TMP_DIR/$f" "$BASE_URL/$f"; then
    log "已下载 $f"
  else
    log "[失败] 下载失败：$f（未覆盖任何文件，线上不受影响）"
    rm -rf "$TMP_DIR"
    exit 1
  fi
done

# 3. 覆盖
log "覆盖部署文件..."
for f in "${ALL_FILES[@]}"; do
  mkdir -p "$PROJECT_DIR/$(dirname "$f")"
  cp -f "$TMP_DIR/$f" "$PROJECT_DIR/$f" || fail "覆盖 $f 失败"
  log "已覆盖 $f"
done
rm -rf "$TMP_DIR"

# 4. 装依赖
log "npm install --production ..."
npm install --production || fail "npm install 失败"

# 5. 重启
log "pm2 restart chanlin-server ..."
pm2 restart chanlin-server || fail "pm2 restart 失败"

# 6. 轮询等服务起来（最多 60 秒，每 3 秒一次）
log "等待服务启动（最多 60 秒）..."
UP=0
for i in $(seq 1 20); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 10 "$API_BASE/config/home" || echo 000)"
  if [ "$CODE" = "200" ]; then
    UP=1
    log "服务已响应（第 $i 次检查，config/home 200）"
    break
  fi
  log "服务未就绪（config/home 返回 $CODE），3 秒后重试..."
  sleep 3
done
[ "$UP" = "1" ] || fail "服务 60 秒内未恢复（config/home 未返回 200）"

# 7. 冒烟 5 条，每条重试 3 次间隔 3 秒
# check_http <名称> <期望状态码> <curl 参数...>
check_http() {
  local name="$1" expect="$2"; shift 2
  local try code
  for try in 1 2 3; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 15 "$@" || echo 000)"
    if [ "$code" = "$expect" ]; then
      log "冒烟通过：$name（$code）"
      return 0
    fi
    log "冒烟未通过：$name（期望 $expect，实际 $code，第 $try/3 次）"
    [ "$try" -lt 3 ] && sleep 3
  done
  return 1
}

# check_code <名称> <期望业务 code> <url> <json body>
check_code() {
  local name="$1" expect="$2" url="$3" body="$4"
  local try resp
  for try in 1 2 3; do
    resp="$(curl -s --connect-timeout 5 --max-time 15 -X POST -H 'Content-Type: application/json' -d "$body" "$url" || echo '')"
    if echo "$resp" | grep -q "\"code\"[[:space:]]*:[[:space:]]*$expect"; then
      log "冒烟通过：$name（code $expect）"
      return 0
    fi
    log "冒烟未通过：$name（期望 code $expect，实际响应：$(echo "$resp" | head -c 200)，第 $try/3 次）"
    [ "$try" -lt 3 ] && sleep 3
  done
  return 1
}

SMOKE_FAIL=0
check_http "公开配置接口 /config/app" 200 "$API_BASE/config/app" || SMOKE_FAIL=1
check_http "小程序首页接口 /config/home" 200 "$API_BASE/config/home" || SMOKE_FAIL=1
check_http "禅林接口未登录拦截 /chanlin/buddhas" 401 "$API_BASE/chanlin/buddhas" || SMOKE_FAIL=1
check_code "Google 登录未配置 /app-auth/google" 50301 "$API_BASE/app-auth/google" '{"idToken":"test","credential":"test","token":"test"}' || SMOKE_FAIL=1
check_code "发验证码短信未配置 /app-auth/phone/send-code" 50302 "$API_BASE/app-auth/phone/send-code" '{"phone":"+8613800000000"}' || SMOKE_FAIL=1

if [ "$SMOKE_FAIL" != "0" ]; then
  fail "冒烟验证未全部通过"
fi

log "部署成功：5 条冒烟全部通过。"
log "备份保留在 $BACKUP_DIR，确认稳定后可自行清理。"
log "提醒：记得把 GitHub 仓库改回 Private。"
exit 0
