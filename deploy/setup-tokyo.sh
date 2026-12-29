#!/bin/bash
# 礼若 App 服务东京部署脚本（阿里云轻量 2核1G Ubuntu）
# 用法：curl -fsSL https://cdn.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main/deploy/setup-tokyo.sh | bash
set -u
APP_DIR=/www/wwwroot/chanlin-app/server
REPO_BASES=(
  "https://cdn.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main"
  "https://fastly.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main"
  "https://gcore.jsdelivr.net/gh/Dahua007/liruo-emulator-test@main"
  "https://cdn.statically.io/gh/Dahua007/liruo-emulator-test@main"
)
FILES=(
  agreement.txt app.js ecosystem.config.js migrate.js package-lock.json package.json privacy.txt upgrade-db.js
  config/db.js config/wxToken.js middleware/auth.js
  routes/admin.js routes/anniversary.js routes/appAuth.js routes/bodhi.js routes/chanlin.js routes/config.js
  routes/content.js routes/duo.js routes/fortune.js routes/lotus.js routes/meditation.js routes/monument.js
  routes/pay.js routes/release.js routes/restore.js routes/siyu.js routes/upload.js routes/user.js routes/xpay.js
  scripts/check-bodhi.js scripts/check-egg.js scripts/getTemplateDetail.js scripts/import-meditation-sounds.js
  scripts/migrate-app-auth.js scripts/migrate-bodhi-address.js scripts/migrate-siyu.js
  services/appAuthSchema.js services/buddhaEgg.js services/chanlinConfig.js services/cosStorage.js
  services/fortuneLedger.js services/fortuneRecharge.js services/fortuneTask.js services/googleAuth.js
  services/meditationSounds.js services/membership.js services/muyuSkin.js services/reminderScheduler.js
  services/restoreProvider.js services/signRanking.js services/signText.js services/sms.js
  services/subscribeMessage.js services/xpayClient.js services/xpayReconcile.js
  utils/beijingTime.js utils/security.js
)
echo "===== 礼若 App 东京部署开始 ====="
export DEBIAN_FRONTEND=noninteractive
if ! command -v node >/dev/null || [ "$(node -v | cut -c2-3)" -lt 20 ] 2>/dev/null; then
  echo "[1/7] 安装 Node 20..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null 2>&1
  apt-get install -y nodejs >/dev/null 2>&1
fi
echo "Node: $(node -v)"
command -v pm2 >/dev/null || { echo "[2/7] 安装 pm2..."; npm install -g pm2 >/dev/null 2>&1; }
command -v nginx >/dev/null || { echo "[3/7] 安装 nginx..."; apt-get update -qq && apt-get install -y nginx >/dev/null 2>&1; }

echo "[4/7] 下载 App 服务代码..."
TMP=$(mktemp -d)
FAIL=0
for f in "${FILES[@]}"; do
  mkdir -p "$TMP/$(dirname "$f")"
  ok=0
  for base in "${REPO_BASES[@]}"; do
    for try in 1 2 3; do
      if curl -fsSL -m 30 -o "$TMP/$f" "$base/app-server/$f" && [ -s "$TMP/$f" ]; then ok=1; break 2; fi
      sleep 2
    done
  done
  [ $ok -eq 0 ] && { echo "下载失败: $f"; FAIL=1; }
done
if [ $FAIL -ne 0 ]; then echo "有文件下载失败，未部署，请重试（确认仓库为 Public）"; exit 1; fi
mkdir -p "$APP_DIR/uploads" "$APP_DIR/logs"
cp -r "$TMP"/. "$APP_DIR"/
rm -rf "$TMP"

cd "$APP_DIR"
if [ ! -f .env ]; then
  echo "[5/7] 生成 .env..."
  JWT=$(head -c 48 /dev/urandom | base64 | tr -d '/+=\n')
  cat > .env <<EOF
PORT=3000
NODE_ENV=production
JWT_SECRET=$JWT
GOOGLE_OAUTH_CLIENT_ID=550294662246-7eupltre0p3q6eg34gqvu0tfrjk51lk3.apps.googleusercontent.com
# 以下待填：COS 存储桶（与小程序同一个）
COS_SECRET_ID=
COS_SECRET_KEY=
COS_BUCKET=
COS_REGION=
COS_DOMAIN=https://img.linshan.xyz
# 老照片修复 AI（与小程序相同）
BAIDU_API_KEY=
BAIDU_SECRET_KEY=
TENCENT_TOKENHUB_API_KEY=
# 短信（暂未开通，留空则发验证码返回未开通）
SMS_PROVIDER=
TENCENT_SMS_SECRET_ID=
TENCENT_SMS_SECRET_KEY=
TENCENT_SMS_SDK_APP_ID=
TENCENT_SMS_SIGN_NAME=
TENCENT_SMS_TEMPLATE_ID=
# 后台账号（东京独立后台，改成你自己的）
ADMIN_USER=admin
ADMIN_PASS=请改成强密码
EOF
  chmod 600 .env
  echo ".env 已生成，COS/AI 密钥待填：nano $APP_DIR/.env"
else
  echo "[5/7] .env 已存在，保留不动"
fi

echo "[6/7] 安装依赖（1G 内存可能要几分钟）..."
npm install --production --no-audit --no-fund 2>&1 | tail -2

echo "[7/7] 启动服务 + nginx 反代..."
pm2 delete chanlin-app >/dev/null 2>&1
pm2 start app.js --name chanlin-app --max-memory-restart 600M >/dev/null
pm2 save >/dev/null 2>&1
cat > /etc/nginx/sites-available/chanlin-app <<'NGINX'
server {
    listen 80;
    server_name app.linshan.xyz _;
    client_max_body_size 20m;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
NGINX
ln -sf /etc/nginx/sites-available/chanlin-app /etc/nginx/sites-enabled/chanlin-app
rm -f /etc/nginx/sites-enabled/default
nginx -t >/dev/null 2>&1 && systemctl restart nginx

echo "等待服务启动..."
for i in $(seq 1 20); do
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/config/home || echo 000)
  [ "$code" = "200" ] && break
  sleep 3
done
echo "本地 config/home: $code"
gcode=$(curl -s -m 10 -o /dev/null -w '%{http_code}' https://www.googleapis.com/oauth2/v3/certs || echo 000)
echo "Google 验票接口连通: $gcode（200 正常）"
echo "===== 部署完成 ====="
echo "下一步：1) DNS 加 app.linshan.xyz A 记录指向本机 IP"
echo "        2) 填 .env 里的 COS/AI 密钥后 pm2 restart chanlin-app"
echo "        3) HTTPS 证书：certbot --nginx -d app.linshan.xyz"
