#!/usr/bin/env bash
# 礼若服务端部署脚本 deploy5
# 逻辑：备份 -> 多镜像重试下载 9 文件 -> 全成功才覆盖 -> npm install -> pm2 restart
#       -> 轮询等待服务就绪 -> 5 条冒烟（重试）-> 任一最终失败自动回滚
set -u

PROJECT_DIR="/www/wwwroot/chanlin/server"
API_BASE="https://api.linshan.xyz/api"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$PROJECT_DIR/backup-$TIMESTAMP"
TMP_DIR="$(mktemp -d /tmp/liruo-deploy.XXXXXX)"

FILES=(
  "app.js"
  "config/db.js"
  "routes/config.js"
  "routes/appAuth.js"
  "services/appAuthSchema.js"
  "services/googleAuth.js"
  "services/sms.js"
  "package.json"
  "package-lock.json"
)
OLD_FILES=(
  "app.js"
  "package.json"
  "package-lock.json"
  "config/db.js"
  "routes/config.js"
)
NEW_FILES=(
  "routes/appAuth.js"
  "services/appAuthSchema.js"
  "services/googleAuth.js"
  "services/sms.js"
)
MIRRORS=(
  "https://cdn.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main/deploy"
  "https://fastly.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main/deploy"
  "https://gcore.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main/deploy"
  "https://cdn.statically.io/gh/Dahua007/liruo-emulator-test@main/deploy"
)

log() { echo "[部署] $*"; }
fail() { log "[失败] $*"; }

cleanup_tmp() { rm -rf "$TMP_DIR"; }
trap cleanup_tmp EXIT

rollback() {
  log "开始自动回滚（备份目录: $BACKUP_DIR）..."
  local f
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
  log "回滚完成，线上已恢复原样（数据库未覆盖回滚，新字段旧代码不读）。"
}

# 前置检查
if [ ! -d "$PROJECT_DIR" ]; then
  fail "项目目录不存在: $PROJECT_DIR"
  exit 1
fi
for cmd in curl pm2 npm; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    fail "缺少命令: $cmd"
    exit 1
  fi
done

# 备份
log "备份 chanlin.db 和 5 个旧文件到 $BACKUP_DIR ..."
mkdir -p "$BACKUP_DIR"
if [ -f "$PROJECT_DIR/chanlin.db" ]; then
  cp -f "$PROJECT_DIR/chanlin.db" "$BACKUP_DIR/chanlin.db"
  log "已备份 chanlin.db"
fi
for f in "${OLD_FILES[@]}"; do
  if [ -f "$PROJECT_DIR/$f" ]; then
    mkdir -p "$BACKUP_DIR/$(dirname "$f")"
    cp -f "$PROJECT_DIR/$f" "$BACKUP_DIR/$f"
    log "已备份 $f"
  fi
done

# 下载 9 个文件（多镜像轮换、每文件重试 5 次、单次超时 20 秒）
log "下载 9 个部署文件..."
for f in "${FILES[@]}"; do
  mkdir -p "$TMP_DIR/$(dirname "$f")"
  ok=0
  attempt=1
  while [ "$attempt" -le 5 ]; do
    for mirror in "${MIRRORS[@]}"; do
      if curl -fsSL --connect-timeout 10 --max-time 20 -o "$TMP_DIR/$f" "$mirror/$f"; then
        ok=1
        break 2
      fi
    done
    log "下载 $f 第 $attempt 次失败，重试..."
    attempt=$((attempt + 1))
    sleep 2
  done
  if [ "$ok" -ne 1 ] || [ ! -s "$TMP_DIR/$f" ]; then
    fail "下载失败: $f（未覆盖任何文件，线上不受影响）"
    exit 1
  fi
  log "已下载 $f"
done

# 覆盖
log "覆盖文件到 $PROJECT_DIR ..."
for f in "${FILES[@]}"; do
  mkdir -p "$PROJECT_DIR/$(dirname "$f")"
  cp -f "$TMP_DIR/$f" "$PROJECT_DIR/$f"
done

# 安装依赖
log "安装依赖 npm install --production ..."
cd "$PROJECT_DIR" || { fail "无法进入项目目录"; rollback; exit 1; }
if ! npm install --production; then
  fail "npm install 失败"
  rollback
  exit 1
fi

# 重启
log "重启服务 chanlin-server ..."
if ! pm2 restart chanlin-server; then
  fail "pm2 restart 失败"
  rollback
  exit 1
fi

# 轮询等待服务就绪（最多 60 秒，每 3 秒查 config/home）
log "等待服务启动（最多 60 秒）..."
ready=0
waited=0
while [ "$waited" -lt 60 ]; do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$API_BASE/config/home" || echo 000)"
  if [ "$code" = "200" ]; then
    ready=1
    log "服务已就绪（config/home 返回 200）"
    break
  fi
  log "等待中... config/home 当前返回 $code"
  sleep 3
  waited=$((waited + 3))
done
if [ "$ready" -ne 1 ]; then
  fail "服务 60 秒内未就绪"
  rollback
  exit 1
fi

# 冒烟验证（每条重试 3 次，间隔 3 秒）
smoke_status() {
  # $1 名称 $2 路径 $3 期望状态码
  local name="$1" path="$2" expect="$3" i code
  for i in 1 2 3; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$API_BASE$path" || echo 000)"
    if [ "$code" = "$expect" ]; then
      log "冒烟通过: $name $path 期望 $expect，实际 $code"
      return 0
    fi
    log "冒烟未通过: $name $path 期望 $expect，实际 $code（第 $i 次）"
    sleep 3
  done
  return 1
}

smoke_code() {
  # $1 名称 $2 路径 $3 POST body $4 期望业务 code
  local name="$1" path="$2" body="$3" expect="$4" i resp
  for i in 1 2 3; do
    resp="$(curl -s --max-time 15 -X POST -H 'Content-Type: application/json' -d "$body" "$API_BASE$path" || echo '')"
    if echo "$resp" | grep -q "\"code\":$expect"; then
      log "冒烟通过: $name $path 期望 code $expect"
      return 0
    fi
    log "冒烟未通过: $name $path 期望 code $expect，实际响应: $resp（第 $i 次）"
    sleep 3
  done
  return 1
}

smoke_ok=1
smoke_status "公开配置接口" "/config/app" "200" || smoke_ok=0
smoke_status "小程序首页配置" "/config/home" "200" || smoke_ok=0
smoke_status "禅林接口未登录拦截" "/chanlin/buddhas" "401" || smoke_ok=0
smoke_code "Google登录未配置" "/app-auth/google" '{}' "50301" || smoke_ok=0
smoke_code "发验证码短信未配置" "/app-auth/phone/send-code" '{"phone":"+8613800000000","type":"register"}' "50302" || smoke_ok=0

if [ "$smoke_ok" -ne 1 ]; then
  fail "冒烟验证未全部通过"
  rollback
  exit 1
fi

log "部署成功：5 条冒烟全部通过。"
log "提醒：记得把 GitHub 仓库改回 Private。"
exit 0
