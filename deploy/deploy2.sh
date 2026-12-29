#!/usr/bin/env bash
# 礼若服务端部署脚本 v2：备份 -> 下载覆盖 -> 装依赖 -> 重启 -> 轮询等待 -> 冒烟验证 -> 失败自动回滚
set -u

PROJECT_DIR="/www/wwwroot/chanlin/server"
BASE_URL="https://raw.githubusercontent.com/Dahua007/liruo-emulator-test/main/deploy"
API_BASE="https://api.linshan.xyz/api"
TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$PROJECT_DIR/backup-$TS"
TMP_DIR="$(mktemp -d /tmp/liruo-deploy.XXXXXX)"

OLD_FILES=("app.js" "package.json" "package-lock.json" "config/db.js" "routes/config.js")
NEW_FILES=("routes/appAuth.js" "services/appAuthSchema.js" "services/googleAuth.js" "services/sms.js")
ALL_FILES=("app.js" "config/db.js" "routes/config.js" "routes/appAuth.js" "services/appAuthSchema.js" "services/googleAuth.js" "services/sms.js" "package.json" "package-lock.json")

log() { echo "[部署] $*"; }

rollback() {
  log "开始自动回滚（备份目录: $BACKUP_DIR）..."
  for f in "${OLD_FILES[@]}"; do
    if [ -f "$BACKUP_DIR/$f" ]; then
      mkdir -p "$PROJECT_DIR/$(dirname "$f")"
      cp -f "$BACKUP_DIR/$f" "$PROJECT_DIR/$f" && log "已还原 $f"
    fi
  done
  for f in "${NEW_FILES[@]}"; do
    rm -f "$PROJECT_DIR/$f" && log "已删除新增文件 $f"
  done
  log "重启服务 chanlin-server ..."
  pm2 restart chanlin-server || true
  rm -rf "$TMP_DIR"
  log "回滚完成，线上已恢复原样。"
}

fail() {
  log "[失败] $*"
  rollback
  exit 1
}

# 前置检查
[ -d "$PROJECT_DIR" ] || { log "[失败] 项目目录不存在: $PROJECT_DIR"; exit 1; }
command -v curl >/dev/null || { log "[失败] 缺少 curl"; exit 1; }
command -v pm2 >/dev/null || { log "[失败] 缺少 pm2"; exit 1; }
cd "$PROJECT_DIR" || exit 1

# 1. 备份
log "备份数据库和旧文件到 $BACKUP_DIR ..."
mkdir -p "$BACKUP_DIR" || { log "[失败] 无法创建备份目录"; exit 1; }
[ -f "$PROJECT_DIR/chanlin.db" ] && cp -f "$PROJECT_DIR/chanlin.db" "$BACKUP_DIR/chanlin.db" && log "已备份 chanlin.db"
for f in "${OLD_FILES[@]}"; do
  if [ -f "$PROJECT_DIR/$f" ]; then
    mkdir -p "$BACKUP_DIR/$(dirname "$f")"
    cp -f "$PROJECT_DIR/$f" "$BACKUP_DIR/$f" && log "已备份 $f"
  fi
done

# 2. 下载 9 个文件到临时目录，全部成功才覆盖
log "下载部署文件..."
for f in "${ALL_FILES[@]}"; do
  mkdir -p "$TMP_DIR/$(dirname "$f")"
  if ! curl -fsSL "$BASE_URL/$f" -o "$TMP_DIR/$f"; then
    log "[失败] 下载 $f 失败，未做任何覆盖"
    rm -rf "$TMP_DIR"
    exit 1
  fi
  log "已下载 $f"
done

# 3. 覆盖
log "覆盖文件..."
for f in "${ALL_FILES[@]}"; do
  mkdir -p "$PROJECT_DIR/$(dirname "$f")"
  cp -f "$TMP_DIR/$f" "$PROJECT_DIR/$f" || fail "覆盖 $f 失败"
done
log "文件覆盖完成"

# 4. 装依赖
log "安装依赖 (npm install --production)..."
npm install --production || fail "npm install 失败"

# 5. 重启
log "重启服务 chanlin-server ..."
pm2 restart chanlin-server || fail "pm2 restart 失败"

# 6. 轮询等待服务起来（最多 60 秒，每 3 秒一次）
log "等待服务启动（最多 60 秒）..."
READY=0
for i in $(seq 1 20); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$API_BASE/config/home" || echo 000)"
  if [ "$CODE" = "200" ]; then
    READY=1
    log "服务已响应 (config/home 200)，第 $i 次检查"
    break
  fi
  log "等待中... config/home 返回 $CODE（第 $i/20 次）"
  sleep 3
done
[ "$READY" = "1" ] || fail "服务 60 秒内未恢复响应"

# 7. 冒烟验证（每条重试 3 次，间隔 3 秒）
check_status() {
  # $1=名称 $2=期望状态码 $3=路径
  local name="$1" expect="$2" path="$3" code
  for t in 1 2 3; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$API_BASE$path" || echo 000)"
    if [ "$code" = "$expect" ]; then
      log "[通过] $name $path -> $code"
      return 0
    fi
    log "[重试] $name $path 期望 $expect 实际 $code（第 $t/3 次）"
    sleep 3
  done
  log "[失败] $name $path 期望 $expect 实际 $code"
  return 1
}

check_code() {
  # $1=名称 $2=期望业务 code $3=路径 $4=POST body
  local name="$1" expect="$2" path="$3" body="$4" resp
  for t in 1 2 3; do
    resp="$(curl -s --max-time 10 -X POST -H 'Content-Type: application/json' -d "$body" "$API_BASE$path" || echo '')"
    if echo "$resp" | grep -q "\"code\":$expect"; then
      log "[通过] $name $path -> code $expect"
      return 0
    fi
    log "[重试] $name $path 期望 code $expect 实际响应: $(echo "$resp" | head -c 200)（第 $t/3 次）"
    sleep 3
  done
  log "[失败] $name $path 期望 code $expect"
  return 1
}

FAIL=0
check_status "公开配置" "200" "/config/app" || FAIL=1
check_status "小程序首页配置" "200" "/config/home" || FAIL=1
check_status "禅林未登录拦截" "401" "/chanlin/buddhas" || FAIL=1
check_code "Google登录未配置" "50301" "/app-auth/google" '{"idToken":"test"}' || FAIL=1
check_code "发验证码短信未配置" "50302" "/app-auth/phone/send-code" '{"phone":"+8613800000000","scene":"login"}' || FAIL=1

[ "$FAIL" = "0" ] || fail "冒烟验证未全部通过"

rm -rf "$TMP_DIR"
log "部署成功！备份在 $BACKUP_DIR"
log "提醒：记得把 GitHub 仓库改回 Private。"
exit 0
