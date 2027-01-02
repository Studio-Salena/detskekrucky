#!/bin/bash
# Jediný příkaz, který smí spustit klíč nasazení z GitHub Actions.
# V /home/dk-nasazeni/.ssh/authorized_keys:
#   command="/usr/local/lib/detskekrucky/nasazeni.sh",restrict ssh-ed25519 AAAA... github-actions
# Klíč tak neotevře shell – jen převezme web nebo nasadí backend.
set -euo pipefail

prikaz="${SSH_ORIGINAL_COMMAND:-}"
case "$prikaz" in
  web)
    exec /usr/local/lib/detskekrucky/prevzit-web.sh ;;
  backend)
    exec /usr/local/lib/detskekrucky/nasadit-backend.sh origin/main ;;
  backend\ *)
    # Návrat na konkrétní commit: "backend <sha>" (jen hex, 7–40 znaků)
    sha="${prikaz#backend }"
    if [[ ! "$sha" =~ ^[0-9a-f]{7,40}$ ]]; then echo "Neplatný commit" >&2; exit 2; fi
    exec /usr/local/lib/detskekrucky/nasadit-backend.sh "$sha" ;;
  *)
    echo "Neznámý příkaz nasazení" >&2; exit 2 ;;
esac
