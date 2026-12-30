#!/bin/bash
# 礼若 H5 预览站部署 v2（东京服务器）
# v1 把 location 加进了被 nginx 忽略的重复 server 块（conflicting server name）。
# v2：把 include 注入所有 server_name 含 app.linshan.xyz 的 server 块，
# 实际生效的那个必然包含；重复块里的 include 无害。
set -u
echo "=== 礼若 H5 预览站部署 v2 ==="
SHA="33fe73a24e1ef60e7ba2d63d237dd00417af46fd00e2399e3d9b5c7f696ee4a9"
DEST="/var/www/liruo-preview"
SNIPPET="/etc/nginx/snippets/liruo-preview.conf"
TS=$(date +%Y%m%d%H%M%S)
TMP=$(mktemp -d)

# 1. 下载 H5 包（多镜像重试）
ok=0
for M in cdn.jsdelivr.net fastly.jsdelivr.net gcore.jsdelivr.net testingcf.jsdelivr.net; do
  echo "尝试镜像 $M ..."
  if curl -fsSL -m 60 "https://$M/gh/Dahua007/liruo-emulator-test@main/deploy/preview-h5.zip.b64" -o "$TMP/p.b64" && [ -s "$TMP/p.b64" ]; then ok=1; break; fi
done
[ "$ok" = 1 ] || { echo "X 下载失败，未做任何改动（仓库需临时 Public）"; exit 1; }
base64 -d "$TMP/p.b64" > "$TMP/p.zip" || { echo "X 解码失败，未做任何改动"; exit 1; }
echo "$SHA  $TMP/p.zip" | sha256sum -c - >/dev/null || { echo "X 校验不通过，未做任何改动"; exit 1; }
echo "下载校验通过"
command -v unzip >/dev/null || apt-get install -y unzip >/dev/null 2>&1
mkdir -p "$DEST"
rm -rf "${DEST:?}"/*
unzip -qo "$TMP/p.zip" -d "$DEST" || { echo "X 解压失败"; exit 1; }
[ -f "$DEST/index.html" ] || { echo "X index.html 缺失"; exit 1; }
echo "H5 文件已更新到 $DEST"

# 2. 写 location 片段
mkdir -p /etc/nginx/snippets
cat > "$SNIPPET" <<'EOF'
# liruo-preview
location = /preview { return 301 /preview/; }
location /preview/ {
    alias /var/www/liruo-preview/;
    index index.html;
    add_header Cache-Control "no-cache";
    try_files $uri $uri/ /preview/index.html;
}
location /assets/ { alias /var/www/liruo-preview/assets/; }
location /static/ { alias /var/www/liruo-preview/static/; }
EOF

# 3. 注入 include 到所有匹配的 server 块（先备份，记录改动文件供回滚）
CHANGED="$TMP/changed.txt"; : > "$CHANGED"
python3 - "$TS" "$CHANGED" <<'PY'
import os, re, sys, glob
ts, changed_file = sys.argv[1], sys.argv[2]
include_line = "    include /etc/nginx/snippets/liruo-preview.conf; # liruo-preview\n"
candidates = []
for pat in ("/etc/nginx/sites-enabled/*", "/etc/nginx/conf.d/*.conf", "/etc/nginx/nginx.conf"):
    candidates += [p for p in glob.glob(pat) if os.path.isfile(p) and ".bak" not in os.path.basename(p)]
# 把 sites-enabled/conf.d 里的旧备份移走：nginx 会 include 它们，造成 conflicting server name
os.makedirs("/etc/nginx/backups-preview", exist_ok=True)
for pat in ("/etc/nginx/sites-enabled/*.bak*", "/etc/nginx/conf.d/*.bak*"):
    for p in glob.glob(pat):
        dst = "/etc/nginx/backups-preview/" + os.path.basename(p)
        os.rename(p, dst)
        print(f"旧备份移出 include 目录: {p} -> {dst}")
changed = []
for path in candidates:
    try:
        s = open(path).read()
    except Exception:
        continue
    if "app.linshan.xyz" not in s:
        continue
    # 清理 v1 内联 location 残留，避免与 include 重复定义
    if "# liruo-preview" in s and "liruo-preview.conf" not in s:
        s2 = re.sub(r'\n[ \t]*# liruo-preview\n(?:[ \t]*location[^\n]*\n)+', '\n', s)
        if s2 != s:
            print(f"已清理 {path} 中 v1 内联 location")
            s = s2
    # 找所有 server { ... } 块（大括号配平）
    out, i, modified = [], 0, False
    while True:
        m = re.search(r'\bserver\s*\{', s[i:])
        if not m:
            out.append(s[i:]); break
        start = i + m.start(); brace = i + m.end() - 1
        depth, j = 0, brace
        while j < len(s):
            if s[j] == '{': depth += 1
            elif s[j] == '}':
                depth -= 1
                if depth == 0: break
            j += 1
        block = s[start:j+1]
        out.append(s[i:start])
        if re.search(r'server_name[^;]*\bapp\.linshan\.xyz\b', block) and "liruo-preview.conf" not in block:
            block = block[:-1].rstrip() + "\n" + include_line + "}\n"
            modified = True
            print(f"注入 include -> {path} 的一个 app.linshan.xyz server 块")
        out.append(block)
        i = j + 1
    if modified:
        bak = "/etc/nginx/backups-preview/" + os.path.basename(path) + f".bak-preview2-{ts}"
        open(bak, "w").write(s)
        open(path, "w").write("".join(out))
        changed.append(path)
        print(f"已备份 {bak}")
open(changed_file, "w").write("\n".join(changed))
if not changed:
    print("未找到需要注入的 server 块（可能已注入过）")
PY

rollback() {
  echo "回滚 nginx 配置..."
  while IFS= read -r f; do
    bak="/etc/nginx/backups-preview/$(basename "$f").bak-preview2-$TS"
    [ -n "$f" ] && [ -f "$bak" ] && cp "$bak" "$f" && echo "已恢复 $f"
  done < "$CHANGED"
  nginx -t >/dev/null 2>&1 && (systemctl reload nginx 2>/dev/null || nginx -s reload)
}

# 4. 校验并 reload
if ! nginx -t; then
  echo "X nginx 配置校验失败"
  rollback
  exit 1
fi
systemctl reload nginx 2>/dev/null || nginx -s reload
echo "nginx 已 reload"

# 5. 验证
sleep 1
code=$(curl -s -o /dev/null -w '%{http_code}' https://app.linshan.xyz/preview/)
echo "验证 https://app.linshan.xyz/preview/ -> $code"
if [ "$code" = 200 ]; then
  echo "=== 部署完成：手机浏览器打开 https://app.linshan.xyz/preview/ ==="
else
  echo "X 验证未通过，打印 nginx 生效配置中 preview 相关行供排查："
  nginx -T 2>/dev/null | grep -n -B2 -A2 "preview" | head -40
  rollback
  exit 1
fi
