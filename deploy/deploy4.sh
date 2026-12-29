#!/usr/bin/env bash
# 礼若服务端部署脚本 deploy4
# 备份 -> 多镜像重试下载 9 文件 -> 全成功才覆盖 -> 装依赖 -> 重启 -> 轮询 -> 冒烟 -> 失败自动回滚
set -u

PROJECT_DIR="/www/wwwroot/chanlin/server"
API_BASE="https://api.linshan.xyz/api"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$PROJECT_DIR/backup-$TIMESTAMP"
TMP_DIR="$(mktemp -d /tmp/liruo-deploy4.XXXXXX)"

MIRRORS=(
  "https://cdn.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main/deploy"
  "https://fastly.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main/deploy"
  "https://gcore.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main/deploy"
  "https://cdn.statically.io/gh/Dahua007/liruo-emulator-test@main/deploy"
)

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

log() { echo "[部署] $*"; }

cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

rollback() {
  log "开始自动回滚（备份目录：$BACKUP_DIR）..."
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

fail_after_overwrite() {
  log "[失败] $*"
  rollback
  exit 1
}

# 前置检查
if [ ! -d "$PROJECT_DIR" ]; then
  log "[失败] 项目目录不存在：$PROJECT_DIR，未做任何改动。"
  exit 1
fi
for cmd in curl pm2 npm; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    log "[失败] 缺少命令 $cmd，未做任何改动。"
    exit 1
  fi
done

# 备份
log "备份 chanlin.db 和 5 个旧文件到 $BACKUP_DIR ..."
mkdir -p "$BACKUP_DIR"
if [ -f "$PROJECT_DIR/chanlin.db" ]; then
  cp -f "$PROJECT_DIR/chanlin.db" "$BACKUP_DIR/chanlin.db"
  log "已备份 chanlin.db"
else
  log "未找到 chanlin.db，跳过数据库备份（请确认数据库文件名）。"
fi
for f in "${OLD_FILES[@]}"; do
  if [ -f "$PROJECT_DIR/$f" ]; then
    mkdir -p "$BACKUP_DIR/$(dirname "$f")"
    cp -f "$PROJECT_DIR/$f" "$BACKUP_DIR/$f"
    log "已备份 $f"
  else
    log "旧文件不存在，跳过备份：$f"
  fi
done

# 下载：每文件重试 5 次、单次超时 20 秒、镜像轮换
download_file() {
  local rel="$1"
  local dest="$TMP_DIR/$rel"
  mkdir -p "$(dirname "$dest")"
  local attempt mirror url
  for attempt in 1 2 3 4 5; do
    mirror="${MIRRORS[$(( (attempt - 1) % ${#MIRRORS[@]} ))]}"
    url="$mirror/$rel"
    if curl -fsSL --connect-timeout 10 --max-time 20 -o "$dest" "$url" && [ -s "$dest" ]; then
      log "已下载 $rel（第 $attempt 次尝试，镜像 $mirror）"
      return 0
    fi
    log "下载 $rel 第 $attempt 次失败（镜像 $mirror），换镜像重试..."
    sleep 2
  done
  return 1
}

log "从多镜像下载 9 个部署文件（每文件重试 5 次）..."
for f in "${FILES[@]}"; do
  if ! download_file "$f"; then
    log "[失败] 下载失败：$f（未覆盖任何文件，线上不受影响）"
    exit 1
  fi
done
log "9 个文件全部下载成功。"

# 覆盖
log "覆盖文件到 $PROJECT_DIR ..."
for f in "${FILES[@]}"; do
  mkdir -p "$PROJECT_DIR/$(dirname "$f")"
  cp -f "$TMP_DIR/$f" "$PROJECT_DIR/$f" || fail_after_overwrite "覆盖 $f 失败"
  log "已覆盖 $f"
done

# 装依赖
log "安装依赖 npm install --production ..."
cd "$PROJECT_DIR" || fail_after_overwrite "进入项目目录失败"
if ! npm install --production; then
  fail_after_overwrite "npm install 失败"
fi

# 重启
log "重启服务 chanlin-server ..."
if ! pm2 restart chanlin-server; then
  fail_after_overwrite "pm2 restart 失败"
fi

# 轮询等待启动（最多 60 秒，每 3 秒查 config/home）
log "等待服务启动（最多 60 秒）..."
READY=0
for i in $(seq 1 20); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 10 "$API_BASE/config/home" || echo 000)"
  if [ "$CODE" = "200" ]; then
    READY=1
    log "服务已就绪（config/home 返回 200）。"
    break
  fi
  log "等待中... config/home 当前返回 $CODE（第 $i 次）"
  sleep 3
done
if [ "$READY" != "1" ]; then
  fail_after_overwrite "服务 60 秒内未就绪"
fi

# 冒烟验证（每条重试 3 次，间隔 3 秒）
smoke_http() {
  # $1 描述 $2 期望状态码 $3 路径
  local desc="$1" expect="$2" path="$3" attempt code
  for attempt in 1 2 3; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 5 --max-time 10 "$API_BASE$path" || echo 000)"
    if [ "$code" = "$expect" ]; then
      log "冒烟通过：$desc $path 期望 $expect，实际 $code"
      return 0
    fi
    log "冒烟未通过：$desc $path 期望 $expect，实际 $code（第 $attempt 次）"
    sleep 3
  done
  return 1
}

smoke_code() {
  # $1 描述 $2 期望业务 code $3 路径 $4 POST 数据
  local desc="$1" expect="$2" path="$3" data="$4" attempt resp
  for attempt in 1 2 3; do
    resp="$(curl -s --connect-timeout 5 --max-time 10 -X POST -H 'Content-Type: application/json' -d "$data" "$API_BASE$path" || echo '')"
    case "$resp" in
      *"$expect"*)
        log "冒烟通过：$desc $path 期望 code $expect"
        return 0
        ;;
    esac
    log "冒烟未通过：$desc $path 期望 code $expect，实际响应：$resp（第 $attempt 次）"
    sleep 3
  done
  return 1
}

SMOKE_FAIL=0
smoke_http "公开配置接口" "200" "/config/app" || SMOKE_FAIL=1
smoke_http "小程序首页配置" "200" "/config/home" || SMOKE_FAIL=1
smoke_http "禅林接口未登录拦截" "401" "/chanlin/buddhas" || SMOKE_FAIL=1
smoke_code "Google登录未配置" "50301" "/app-auth/google" '{}' || SMOKE_FAIL=1
smoke_code "发验证码短信未配置" "50302" "/app-auth/phone/send-code" '{"phone":"+8613800000000"}' || SMOKE_FAIL=1

if [ "$SMOKE_FAIL" != "0" ]; then
  fail_after_overwrite "冒烟验证未全部通过"
fi

log "部署成功：5 条冒烟验证全部通过。"
log "备份保留在 $BACKUP_DIR，确认无误后可手动清理。"
log "提醒：记得把 GitHub 仓库改回 Private。"
exit 0
