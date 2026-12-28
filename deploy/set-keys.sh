#!/usr/bin/env bash
# Asks for the resolver's two test keys without showing them, and stores each in a file only the
# service can read. Run:  sudo bash /opt/tidelock/deploy/set-keys.sh
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then echo "run with sudo"; exit 1; fi
D=/opt/tidelock/secrets
mkdir -p "$D"; chmod 700 "$D"
umask 077
read -r -s -p "Ethereum test key of the resolver (64 hex, with or without 0x): " K; echo
K="${K#0x}"
if ! [[ "$K" =~ ^[0-9a-fA-F]{64}$ ]]; then echo "not a 64-character hex key"; exit 1; fi
printf '0x%s\n' "$K" > "$D/resolver-evm.key"; unset K
read -r -s -p "IceRoot seed of the resolver (64 hex, from config/resolver-ice.seed): " S; echo
if ! [[ "$S" =~ ^[0-9a-fA-F]{64}$ ]]; then echo "not a 64-character hex seed"; exit 1; fi
printf '%s\n' "$S" > "$D/resolver-ice.seed"; unset S
chown -R tidelock:tidelock "$D"; chmod 600 "$D"/*
echo "keys stored in $D (readable only by the service)"
