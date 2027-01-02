#!/bin/bash
# Kopie sifrovanych zaloh VPS02 na Google Drive - VLASTNI ucet/slozka, NESDILENA s web-srv-01
# (docs/stehovani-na-vps.md krok 2.5: "vlastni kopie mimo server, ne sdilena s web-srv-01").
# Stejny recept jako deploy/zalohy/nahrat-na-disk.sh (web-srv-01), jen jiny ZALOHA_KOREN,
# jiny vzor souboru a jina slozka na Disku.
#
# Spousti se:
#   - z zaloha-vps02.sh hned po ulozeni nove zalohy (selhani nahrani zalohu nerusi),
#   - z vlastniho cronu kazdou hodinu - kdyz nahrani jednou selze, dalsi beh ho dozene.
#
# Predpoklad: rclone nainstalovany a remote "gdrive" nastaveny (rclone config) - VLASTNIMI
# udaji majitelky primo na serveru, NIKDY pres chat/repo. Bez nastaveneho remote tento skript
# jen nahlasi chybu a skonci (zaloha samotna tim neni ohrozena).
set -uo pipefail
umask 077
ZALOHA_KOREN="${ZALOHA_KOREN:-/root/zaloha-detskekrucky-vps02}"
ADRESAR="$ZALOHA_KOREN/zalohy"
STAV_DIR="${STAV_DIR:-$ZALOHA_KOREN/stav}"
DRIVE_CIL="${DRIVE_CIL:-gdrive:Zalohy-server/detskekrucky-vps02}"
DRZET_DNI="${DRZET_DNI:-60}"
MIN_PONECHAT="${MIN_PONECHAT:-14}"
RCLONE_TIMEOUT="${RCLONE_TIMEOUT:-600}"
VZOR='detskekrucky-vps02-*.sql.gz.aes'
OAUTH_VZOR='oauth2?:|invalid_grant|token expired|couldn.t fetch token|unauthorized_client|token.*revoked'

mkdir -p "$ZALOHA_KOREN"
cd "$ZALOHA_KOREN" 2>/dev/null && { touch .env; source ./.env; }
source "$(dirname "$0")/upozorneni-vps02.sh"
loguj() { echo "$(date '+%Y-%m-%d %H:%M:%S') disk: $*"; }

if ! command -v rclone >/dev/null 2>&1; then
  loguj "CHYBA: rclone neni nainstalovany"
  exit 1
fi
if ! rclone listremotes 2>/dev/null | grep -q '^gdrive:$'; then
  loguj "CHYBA: rclone remote 'gdrive' neni nastaveny (rclone config na serveru, vlastnimi udaji) - kopie na Disk se zatim nevytvari"
  exit 1
fi

mkdir -p "$STAV_DIR"
if command -v flock >/dev/null 2>&1; then
  exec 8>"$STAV_DIR/nahrani.lock"
  flock -n 8 || { loguj "nahravani uz bezi"; exit 0; }
fi

ls "$ADRESAR"/$VZOR >/dev/null 2>&1 || { loguj "CHYBA: na serveru neni zadna zaloha k nahrani"; exit 1; }

CHYBOVY_VYSTUP=$(mktemp)
if ! timeout "$RCLONE_TIMEOUT" rclone copy "$ADRESAR" "$DRIVE_CIL" --include "$VZOR" 2>"$CHYBOVY_VYSTUP"; then
  if grep -qiE "$OAUTH_VZOR" "$CHYBOVY_VYSTUP"; then
    loguj "CHYBA: nahrani selhalo kvuli prihlaseni (OAuth) ke Google Disku"
    upozornit oauth_vps02 chyba "přihlášení ke Google Disku (VPS02)" \
      "Nahrání zálohy na Google Disk selhalo kvůli přihlášení (OAuth) - token pravděpodobně vypršel nebo byl odvolán. Je potřeba se znovu přihlásit přímo na serveru: rclone config reconnect gdrive: (nebo rclone config)."
  else
    loguj "CHYBA: nahrani na Google Drive selhalo (zkusi se znovu pri dalsim behu)"
    upozornit nahrani_vps02 chyba "nahrání zálohy na Google Disk (VPS02)" \
      "Nahrání zálohy na Google Disk selhalo (ne přihlášení - spíš výpadek spojení nebo přístupu k Disku). Zkusí se znovu při dalším běhu."
  fi
  rm -f "$CHYBOVY_VYSTUP"
  exit 1
fi
rm -f "$CHYBOVY_VYSTUP"
upozornit oauth_vps02 ok "přihlášení ke Google Disku (VPS02)" "Nahrání na Google Disk proběhlo, přihlášení (OAuth) funguje."
upozornit nahrani_vps02 ok "nahrání zálohy na Google Disk (VPS02)" "Nahrání zálohy na Google Disk proběhlo v pořádku."

# ── mazani starych kopii na Disku ──
if ! VYPIS=$(timeout "$RCLONE_TIMEOUT" rclone lsf "$DRIVE_CIL" --include "$VZOR" 2>/dev/null); then
  loguj "nahrano; vypis Disku se nepodaril, nic se nemaze"
  exit 0
fi
HRANICE=$(date -d "-$DRZET_DNI days" +%F)
mapfile -t SOUBORY < <(printf '%s\n' "$VYPIS" | grep -E '^detskekrucky-vps02-[0-9]{4}-[0-9]{2}-[0-9]{2}\.sql\.gz\.aes$' | sort -r)
SMAZANO=0
for i in "${!SOUBORY[@]}"; do
  [ "$i" -lt "$MIN_PONECHAT" ] && continue
  f="${SOUBORY[$i]}"; d="${f#detskekrucky-vps02-}"; d="${d%%.*}"
  if [[ "$d" < "$HRANICE" ]]; then
    timeout "$RCLONE_TIMEOUT" rclone deletefile "$DRIVE_CIL/$f" 2>/dev/null && SMAZANO=$((SMAZANO + 1))
  fi
done
loguj "OK, na Disku ${#SOUBORY[@]} zaloh, smazano starsich nez $DRZET_DNI dni: $SMAZANO"
exit 0
