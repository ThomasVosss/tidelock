#!/usr/bin/env bash
# Installs a Tidelock resolver as a service on a Debian or Ubuntu server.
# Run from the unpacked folder:  sudo bash deploy/install-server.sh
# It never asks for, prints or stores a key: you put the keys in place yourself afterwards.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then echo "run with sudo"; exit 1; fi
SRC="$(cd "$(dirname "$0")/.." && pwd)"
DEST=/opt/tidelock

# Node.js 20 or newer
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  echo "installing Node.js 22"
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

id tidelock >/dev/null 2>&1 || useradd --system --home "$DEST" --shell /usr/sbin/nologin tidelock

mkdir -p "$DEST"
cp -a "$SRC"/. "$DEST"/
mkdir -p "$DEST/data" "$DEST/secrets"
cd "$DEST"
sudo -u tidelock true 2>/dev/null || true
# The full install: the contract is compiled here (solc is a development package), and the resolver
# reads the compiled escrow from build/.
npm ci --no-audit --no-fund
npm run compile
[ -f config/resolver.json ] || cp config/resolver.public-testnet.example.json config/resolver.json
[ -f config/risk-extra.txt ] || cp config/risk-extra.example.txt config/risk-extra.txt

chown -R tidelock:tidelock "$DEST"
chmod 700 "$DEST/secrets"

cp deploy/tidelock-resolver.service /etc/systemd/system/tidelock-resolver.service
systemctl daemon-reload

cat <<MSG

Installed in $DEST. The service is not started yet. Next:

1. Put the two keys in place (the commands read them without showing them):
     sudo bash $DEST/deploy/set-keys.sh
2. Check the prices and limits in $DEST/config/resolver.json
3. First start only:
     sudo systemctl set-environment RESOLVER_FIRST_RUN=1
     sudo systemctl enable --now tidelock-resolver
     sudo systemctl unset-environment RESOLVER_FIRST_RUN
4. Follow the log:
     sudo journalctl -u tidelock-resolver -f
MSG
