#!/bin/bash
# 礼若 H5 预览站部署 v1（东京服务器）
set -u
echo "=== 礼若 H5 预览站部署 v1 ==="
SHA="33fe73a24e1ef60e7ba2d63d237dd00417af46fd00e2399e3d9b5c7f696ee4a9"
DEST="/var/www/liruo-preview"
CONF="/etc/nginx/sites-enabled/chanlin-app"
TMP=$(mktemp -d)
ok=0
for M in cdn.jsdelivr.net fastly.jsdelivr.net gcore.jsdelivr.net testingcf.jsdelivr.net; do
  echo "尝试镜像 $M ..."
  if curl -fsSL -m 60 "https://$M/gh/Dahua007/liruo-emulator-test@main/deploy/preview-h5.zip.b64" -o "$TMP/p.b64" && [ -s "$TMP/p.b64" ]; then ok=1; break; fi
done
[ "$ok" = 1 ] || { echo "X 下载失败，未做任何改动"; exit 1; }
base64 -d "$TMP/p.b64" > "$TMP/p.zip" || { echo "X 解码失败，未做任何改动"; exit 1; }
echo "$SHA  $TMP/p.zip" | sha256sum -c - >/dev/null || { echo "X 校验不通过，未做任何改动"; exit 1; }
echo "下载校验通过"
command -v unzip >/dev/null || apt-get install -y unzip >/dev/null 2>&1
mkdir -p "$DEST"
rm -rf "$DEST"/* 
unzip -qo "$TMP/p.zip" -d "$DEST" || { echo "X 解压失败"; exit 1; }
[ -f "$DEST/index.html" ] || { echo "X index.html 缺失"; exit 1; }
if ! grep -q "liruo-preview" "$CONF"; then
  cp "$CONF" "$CONF.bak-preview-$(date +%Y%m%d%H%M%S)"
  python3 - "$CONF" <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
loc='''
    # liruo-preview
    location = /preview { return 301 /preview/; }
    location /preview/ { alias /var/www/liruo-preview/; index index.html; add_header Cache-Control "no-cache"; try_files $uri $uri/ /preview/index.html; }
    location /assets/ { alias /var/www/liruo-preview/assets/; }
    location /static/ { alias /var/www/liruo-preview/static/; }
'''
i=s.rstrip().rfind('}')
open(p,'w').write(s[:i]+loc+s[i:])
PY
  nginx -t || { echo "X nginx 配置错误，已备份原文件请恢复"; exit 1; }
  systemctl reload nginx || nginx -s reload
  echo "nginx 已加入预览站路由"
else
  echo "nginx 预览路由已存在，仅更新文件"
fi
sleep 1
code=$(curl -s -o /dev/null -w '%{http_code}' https://app.linshan.xyz/preview/)
echo "验证 https://app.linshan.xyz/preview/ -> $code"
[ "$code" = 200 ] && echo "=== 部署完成：手机浏览器打开 https://app.linshan.xyz/preview/ ===" || { echo "X 验证未通过"; exit 1; }
