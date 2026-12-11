#!/usr/bin/env bash
set -Eeuo pipefail

APP_DIR=/opt/personal-notes
DATA_DIR=/var/lib/personal-notes
SERVICE_NAME=personal-notes
SERVICE_USER=personal-notes
WEBROOT=/var/www/letsencrypt
TTY=/dev/tty
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
SITE_SOURCE_DIR="$SCRIPT_DIR/site"

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nОШИБКА: %s\n' "$*" >&2; exit 1; }

[[ ${EUID} -eq 0 ]] || die 'Запустите установщик от root: sudo bash install-vps.sh.'
[[ -r "$TTY" && -w "$TTY" ]] || die 'Для ввода учётных данных запустите скрипт в интерактивном терминале.'
[[ -d "$SITE_SOURCE_DIR" ]] || die 'Рядом с установщиком нет папки site. Распакуйте весь архив и запустите скрипт из извлечённой папки.'
for required_file in server.js package.json package-lock.json scripts/create-superadmin.js; do
  [[ -f "$SITE_SOURCE_DIR/$required_file" ]] || die "В архиве отсутствует обязательный файл site/$required_file."
done
[[ -d "$SITE_SOURCE_DIR/public" ]] || die 'В архиве отсутствует папка site/public.'

if [[ -e "$APP_DIR" || -e "$DATA_DIR" || -e "/etc/systemd/system/${SERVICE_NAME}.service" ]]; then
  die "Обнаружена существующая установка. Скрипт рассчитан на чистый сервер и не будет перезаписывать $APP_DIR или $DATA_DIR."
fi

[[ -r /etc/os-release ]] || die 'Не удалось определить ОС.'
. /etc/os-release
case "${ID:-}" in
  ubuntu)
    [[ "${VERSION_ID%%.*}" -ge 22 ]] || die 'Поддерживается Ubuntu 22.04 и новее.'
    ;;
  debian)
    [[ "${VERSION_ID%%.*}" -ge 12 ]] || die 'Поддерживается Debian 12 и новее.'
    ;;
  *)
    die 'Поддерживаются Ubuntu 22.04+ и Debian 12+.'
    ;;
esac

read_text() {
  local prompt="$1" variable="$2" default="${3:-}" value=''
  if [[ -n "$default" ]]; then
    read -r -p "$prompt [$default]: " value <"$TTY"
    value="${value:-$default}"
  else
    read -r -p "$prompt: " value <"$TTY"
  fi
  printf -v "$variable" '%s' "$value"
}
read_secret() {
  local prompt="$1" variable="$2" value=''
  IFS= read -r -s -p "$prompt: " value <"$TTY"
  printf '\n' >"$TTY"
  printf -v "$variable" '%s' "$value"
}

say 'Параметры сайта и нового супер администратора'
read_text 'Публичный IPv4-адрес или домен VPS' SITE_HOST
SITE_HOST="${SITE_HOST,,}"
if [[ "$SITE_HOST" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
  CERT_KIND=ip
  IFS=. read -r ip1 ip2 ip3 ip4 <<<"$SITE_HOST"
  for octet in "$ip1" "$ip2" "$ip3" "$ip4"; do
    [[ "$octet" =~ ^[0-9]{1,3}$ ]] && (( 10#$octet <= 255 )) || die 'Указан неверный IPv4-адрес.'
  done
else
  [[ "$SITE_HOST" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] || die 'Укажите публичный IPv4-адрес или домен вида notes.example.com.'
  CERT_KIND=domain
fi
read_text 'Путь сайта (введите / для корня)' SITE_PATH '/notes'
if [[ "$SITE_PATH" == '/' || -z "$SITE_PATH" ]]; then
  SITE_PATH=''
else
  SITE_PATH="/${SITE_PATH#/}"
  SITE_PATH="${SITE_PATH%/}"
  [[ "$SITE_PATH" =~ ^(/[A-Za-z0-9_-]+)+$ && "$SITE_PATH" != *'..'* ]] || die 'Путь может содержать только латинские буквы, цифры, дефисы и подчёркивания.'
fi
read_text 'Email супер администратора и сертификата' ADMIN_EMAIL
[[ "$ADMIN_EMAIL" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ && ${#ADMIN_EMAIL} -le 254 ]] || die 'Укажите корректный email.'
read_text 'Логин супер администратора' ADMIN_LOGIN 'DeS'
[[ "$ADMIN_LOGIN" =~ ^[A-Za-z0-9_]{3,24}$ ]] || die 'Логин должен содержать 3–24 латинских символа, цифры или _.'
read_secret 'Пароль супер администратора (8–256 символов)' ADMIN_PASSWORD
[[ ${#ADMIN_PASSWORD} -ge 8 && ${#ADMIN_PASSWORD} -le 256 ]] || die 'Пароль должен содержать 8–256 символов.'
read_secret 'Повторите пароль' ADMIN_PASSWORD_CONFIRM
[[ "$ADMIN_PASSWORD" == "$ADMIN_PASSWORD_CONFIRM" ]] || die 'Пароли не совпадают.'
unset ADMIN_PASSWORD_CONFIRM

printf '\nБудет установлено: https://%s%s/\n' "$SITE_HOST" "$SITE_PATH"
read -r -p 'Продолжить? [y/N]: ' CONFIRM <"$TTY"
[[ "$CONFIRM" == 'y' || "$CONFIRM" == 'Y' ]] || die 'Установка отменена.'

say 'Устанавливаю Node.js 22, Nginx и Certbot'
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl gnupg nginx snapd python3
install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o /tmp/nodesource-repo.gpg.key
gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg /tmp/nodesource-repo.gpg.key
chmod 0644 /etc/apt/keyrings/nodesource.gpg
rm -f /tmp/nodesource-repo.gpg.key
NODE_ARCH="$(dpkg --print-architecture)"
case "$NODE_ARCH" in amd64|arm64) ;; *) die "Node.js 22 для архитектуры $NODE_ARCH не поддерживается этим установщиком." ;; esac
printf 'deb [arch=%s signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main\n' "$NODE_ARCH" >/etc/apt/sources.list.d/nodesource.list
apt-get update
apt-get install -y nodejs
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 5)) process.exit(1)'

systemctl enable --now snapd.socket
snap install core
snap install --classic certbot
ln -sf /snap/bin/certbot /usr/local/bin/certbot

say 'Ставлю файлы сайта и создаю супер администратора'
if ! getent passwd "$SERVICE_USER" >/dev/null; then
  useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin "$SERVICE_USER"
fi
install -d -o root -g "$SERVICE_USER" -m 0750 "$APP_DIR"
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 0750 "$DATA_DIR" "$DATA_DIR/attachments"
cp -a "$SITE_SOURCE_DIR/." "$APP_DIR/"
npm ci --prefix "$APP_DIR" --omit=dev --no-audit --no-fund
chown -R root:"$SERVICE_USER" "$APP_DIR"
find "$APP_DIR" -type d -exec chmod 0750 {} +
find "$APP_DIR" -type f -exec chmod 0640 {} +

cat >"$APP_DIR/.env" <<ENV
PORT=3000
HOST=127.0.0.1
NODE_ENV=production
TRUST_PROXY=1
BASE_PATH=$SITE_PATH
DB_PATH=$DATA_DIR/notes.sqlite
UPLOAD_DIR=$DATA_DIR/attachments
APP_PUBLIC_URL=https://$SITE_HOST$SITE_PATH/
SMTP_HOST=smtp.resend.com
SMTP_PORT=465
SMTP_SECURE=1
SMTP_USER=resend
SMTP_PASS=
SMTP_FROM=
ENV
chown root:"$SERVICE_USER" "$APP_DIR/.env"
chmod 0640 "$APP_DIR/.env"
runuser -u "$SERVICE_USER" -- env \
  DB_PATH="$DATA_DIR/notes.sqlite" \
  SUPERADMIN_LOGIN="$ADMIN_LOGIN" \
  SUPERADMIN_EMAIL="$ADMIN_EMAIL" \
  SUPERADMIN_PASSWORD="$ADMIN_PASSWORD" \
  node "$APP_DIR/scripts/create-superadmin.js"
unset ADMIN_PASSWORD

cat >/etc/systemd/system/${SERVICE_NAME}.service <<UNIT
[Unit]
Description=Personal Notes web service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env
ExecStart=/usr/bin/node $APP_DIR/server.js
Restart=on-failure
RestartSec=3
UMask=0027
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable "$SERVICE_NAME"

say 'Получаю HTTPS-сертификат'
install -d -m 0755 "$WEBROOT/.well-known/acme-challenge" /etc/nginx/sites-available /etc/nginx/sites-enabled
cat >/etc/nginx/sites-available/${SERVICE_NAME}.conf <<NGINX_HTTP
server {
    listen 80;
    server_name $SITE_HOST;
    location ^~ /.well-known/acme-challenge/ {
        root $WEBROOT;
        default_type text/plain;
    }
    location / { return 404; }
}
NGINX_HTTP
ln -s "/etc/nginx/sites-available/${SERVICE_NAME}.conf" "/etc/nginx/sites-enabled/${SERVICE_NAME}.conf"
nginx -t
systemctl enable --now nginx
if [[ "$CERT_KIND" == ip ]]; then
  certbot certonly --non-interactive --agree-tos --email "$ADMIN_EMAIL" \
    --webroot --webroot-path "$WEBROOT" --preferred-profile shortlived --ip-address "$SITE_HOST" --cert-name "$SITE_HOST"
else
  certbot certonly --non-interactive --agree-tos --no-eff-email --email "$ADMIN_EMAIL" \
    --webroot --webroot-path "$WEBROOT" -d "$SITE_HOST" --cert-name "$SITE_HOST"
fi
CERT_DIR="/etc/letsencrypt/live/$SITE_HOST"
[[ -s "$CERT_DIR/fullchain.pem" && -s "$CERT_DIR/privkey.pem" ]] || die 'Certbot не создал TLS-сертификат.'

if [[ -n "$SITE_PATH" ]]; then
  APP_REDIRECT="location = $SITE_PATH { return 308 $SITE_PATH/; }"
  APP_LOCATION="location ^~ $SITE_PATH/"
else
  APP_REDIRECT=''
  APP_LOCATION='location /'
fi
cat >/etc/nginx/sites-available/${SERVICE_NAME}.conf <<NGINX_TLS
server {
    listen 80;
    server_name $SITE_HOST;
    location ^~ /.well-known/acme-challenge/ {
        root $WEBROOT;
        default_type text/plain;
    }
    location / { return 301 https://\$host\$request_uri; }
}

server {
    listen 443 ssl;
    server_name $SITE_HOST;
    ssl_certificate $CERT_DIR/fullchain.pem;
    ssl_certificate_key $CERT_DIR/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    add_header Strict-Transport-Security "max-age=31536000" always;
    $APP_REDIRECT
    $APP_LOCATION {
        client_max_body_size 11m;
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 60s;
    }
}
NGINX_TLS

install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
cat >/etc/letsencrypt/renewal-hooks/deploy/90-personal-notes-nginx <<'HOOK'
#!/bin/sh
/usr/sbin/nginx -t && /usr/bin/systemctl reload nginx
HOOK
chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/90-personal-notes-nginx
nginx -t
systemctl reload nginx
systemctl disable --now snap.certbot.renew.timer 2>/dev/null || true
cat >/etc/systemd/system/personal-notes-certbot-renew.service <<'RENEW_SERVICE'
[Unit]
Description=Renew personal-notes TLS certificates

[Service]
Type=oneshot
ExecStart=/snap/bin/certbot renew --quiet
RENEW_SERVICE
cat >/etc/systemd/system/personal-notes-certbot-renew.timer <<'RENEW_TIMER'
[Unit]
Description=Daily renewal check for personal-notes TLS certificates

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true
Unit=personal-notes-certbot-renew.service

[Install]
WantedBy=timers.target
RENEW_TIMER
systemctl daemon-reload
systemctl enable --now personal-notes-certbot-renew.timer
systemctl enable --now "$SERVICE_NAME"

say 'Установка завершена'
printf 'Сайт: https://%s%s/\n' "$SITE_HOST" "$SITE_PATH"
printf 'Логин супер администратора: %s\n' "$ADMIN_LOGIN"
printf 'Хранилище базы и файлов: %s\n' "$DATA_DIR"
printf 'Проверьте, что входящие порты TCP 80 и 443 открыты в панели VPS.\n'
if [[ "$CERT_KIND" == ip ]]; then
  printf 'Для IP-адреса Certbot обновляет короткоживущий сертификат автоматически.\n'
fi
