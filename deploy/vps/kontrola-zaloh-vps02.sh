#!/bin/bash
# Nezavisla kontrola zaloh VPS02 (vlastni hodinovy cron - NEZAVISLE na zaloha-vps02.sh,
# takze upozorni i tehdy, kdyz se zalohovaci uloha vubec nespusti). Stejny vzor jako
# deploy/zalohy/kontrola-zaloh.sh na web-srv-01, upraveno pro VPS02 (vlastni soubory,
# vlastni Drive slozka) a navic s rozlisenim "OAuth u Google Disku vyprsel/selhal" od
# obecneho vypadku spojeni - u testovaciho rezimu OAuth klienta (7 dni) je to hlavni
# ocekavana pricina vypadku kopie mimo server.
#
# Rozlisuje tri stavy a hlasi je zvlast (upozorneni-vps02.sh - omezene opakovani,
# oznameni obnoveni):
#   lokalni      - na serveru je sifrovana zaloha mladsi nez MAX_STARI_MISTNI_H, ma rozumnou
#                  velikost a jde desifrovat az do konce dumpu,
#   mimo_server  - na Google Drive je soubor se STEJNYM MD5 jako nektera mistni zaloha mladsi
#                  nez MAX_STARI_MIMO_H,
#   oauth        - rclone konkretne hlasi problem s OAuth prihlasenim (vyprsely/neplatny
#                  token) - jiny text upozorneni, aby bylo jasne, ze je potreba znovu
#                  "rclone config reconnect gdrive:" primo na serveru, ne jen cekat.
# Nic nemaze ani nemeni na zalohach. Do zprav jde jen stari, velikost a nazev souboru -
# nikdy vystup prikazu v surove podobe (muze obsahovat cesty/tokeny).
set -uo pipefail
umask 077
ZALOHA_KOREN="${ZALOHA_KOREN:-/root/zaloha-detskekrucky-vps02}"
cd "$ZALOHA_KOREN" || exit 1
touch .env; source ./.env
source "$(dirname "$0")/upozorneni-vps02.sh"

ADRESAR="$ZALOHA_KOREN/zalohy"
HESLO="$ZALOHA_KOREN/.heslo-sifrovani"
DRIVE_CIL="${DRIVE_CIL:-gdrive:Zalohy-server/detskekrucky-vps02}"
MAX_STARI_MISTNI_H="${MAX_STARI_MISTNI_H:-26}"
MAX_STARI_MIMO_H="${MAX_STARI_MIMO_H:-28}"
MIN_VELIKOST_B="${MIN_VELIKOST_B:-20000}"
RCLONE_TIMEOUT="${RCLONE_TIMEOUT:-180}"
VZOR='detskekrucky-vps02-*.sql.gz.aes'
# rclone hlasky pri vyprselem/neplatnem OAuth tokenu (testovaci rezim Google: 7 dni)
OAUTH_VZOR='oauth2?:|invalid_grant|token expired|couldn.t fetch token|unauthorized_client|token.*revoked'

if command -v flock >/dev/null 2>&1; then
  mkdir -p "$STAV_DIR"
  exec 9>"$STAV_DIR/kontrola.lock"
  flock -n 9 || { loguj "kontrola uz bezi"; exit 0; }
fi

TED=$(date +%s)
stari_h() { echo $(( (TED - $(stat -c %Y "$1")) / 3600 )); }

# ── 1) mistni zaloha ──
mapfile -t ZALOHY < <(ls -1t "$ADRESAR"/$VZOR 2>/dev/null)
LOKALNI="ok"; LOKALNI_TEXT=""
if [ "${#ZALOHY[@]}" -eq 0 ]; then
  LOKALNI="chyba"; LOKALNI_TEXT="Na serveru VPS02 není žádná šifrovaná záloha databáze."
else
  NEJNOVEJSI="${ZALOHY[0]}"; JMENO=$(basename "$NEJNOVEJSI"); STARI=$(stari_h "$NEJNOVEJSI"); VELIKOST=$(stat -c %s "$NEJNOVEJSI")
  if [ "$STARI" -ge "$MAX_STARI_MISTNI_H" ]; then
    LOKALNI="chyba"; LOKALNI_TEXT="Poslední záloha na VPS02 ($JMENO) je stará $STARI h (limit $MAX_STARI_MISTNI_H h). Denní záloha se pravděpodobně nespustila nebo selhala."
  elif [ "$VELIKOST" -lt "$MIN_VELIKOST_B" ]; then
    LOKALNI="chyba"; LOKALNI_TEXT="Poslední záloha na VPS02 ($JMENO) je podezřele malá ($VELIKOST B)."
  elif ! { openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -in "$NEJNOVEJSI" -pass file:"$HESLO" 2>/dev/null | gunzip 2>/dev/null | tail -c 300 | grep -q 'PostgreSQL database dump complete'; }; then
    LOKALNI="chyba"; LOKALNI_TEXT="Poslední záloha na VPS02 ($JMENO) nejde dešifrovat nebo není kompletní."
  else
    LOKALNI_TEXT="Poslední záloha na VPS02: $JMENO, stáří $STARI h, $((VELIKOST / 1024)) kB, dešifrování v pořádku."
  fi
fi
upozornit lokalni_vps02 "$LOKALNI" "záloha na VPS02" "$LOKALNI_TEXT"

# ── 2) kopie mimo server (Google Drive) ──
MIMO="chyba"; MIMO_TEXT=""; OAUTH="ok"; OAUTH_TEXT=""
declare -A LOKALNI_MD5=()
for f in "${ZALOHY[@]}"; do
  [ "$(stari_h "$f")" -lt "$MAX_STARI_MIMO_H" ] || continue
  LOKALNI_MD5["$(md5sum < "$f" | cut -c1-32)"]="$(basename "$f")"
done
if [ "${#LOKALNI_MD5[@]}" -eq 0 ]; then
  MIMO_TEXT="Na VPS02 není záloha mladší než $MAX_STARI_MIMO_H h, takže ani její kopie mimo server nemůže být aktuální."
else
  CHYBOVY_VYSTUP=$(mktemp)
  VYPIS=$(timeout "$RCLONE_TIMEOUT" rclone md5sum "$DRIVE_CIL" --include "$VZOR" 2>"$CHYBOVY_VYSTUP"); KOD=$?
  if [ "$KOD" -ne 0 ]; then
    if grep -qiE "$OAUTH_VZOR" "$CHYBOVY_VYSTUP"; then
      OAUTH="chyba"
      OAUTH_TEXT="Přístup k Google Disku selhal kvůli přihlášení (OAuth) - token pravděpodobně vypršel nebo byl odvolán. Je potřeba se znovu přihlásit přímo na serveru: rclone config reconnect gdrive: (nebo rclone config). Dokud se to neudělá, kopie záloh mimo server se nebude aktualizovat."
      MIMO_TEXT="Kopii záloh na Google Drive nejde ověřit - příčina je přihlášení (OAuth), viz samostatné upozornění."
    else
      MIMO_TEXT="Kopii záloh na Google Drive nejde ověřit (rclone skončil s kódem $KOD - výpadek spojení nebo přístupu k Disku, ne přihlášení)."
    fi
  else
    SHODA=""
    while read -r md5 _; do
      [ -n "${md5:-}" ] && [ -n "${LOKALNI_MD5[$md5]:-}" ] && { SHODA="${LOKALNI_MD5[$md5]}"; break; }
    done <<< "$VYPIS"
    if [ -n "$SHODA" ]; then
      MIMO="ok"; MIMO_TEXT="Na Google Drive je shodná kopie zálohy $SHODA."
    else
      MIMO_TEXT="Na Google Drive chybí kopie zálohy mladší než $MAX_STARI_MIMO_H h (nebo se neshoduje se zálohou na VPS02). Nahrávání (nahrat-na-disk-vps02.sh, záznam v disk.log) pravděpodobně selhává."
    fi
  fi
  rm -f "$CHYBOVY_VYSTUP"
fi
upozornit oauth_vps02 "$OAUTH" "přihlášení ke Google Disku (VPS02)" "$OAUTH_TEXT"
# Dokud trvá OAuth chyba, "mimo_server" samo o sobě nehlásit znovu - je to stejná pricina,
# jedno upozorneni staci. Jakmile se OAuth opravi, dalsi beh "mimo_server" normalne vyhodnoti.
if [ "$OAUTH" != "chyba" ]; then
  upozornit mimo_server_vps02 "$MIMO" "kopie zálohy mimo VPS02 (Google Drive)" "$MIMO_TEXT"
fi

echo "$TED lokalni=$LOKALNI mimo_server=$MIMO oauth=$OAUTH" > "$STAV_DIR/posledni-kontrola"
loguj "kontrola: lokalni=$LOKALNI mimo_server=$MIMO oauth=$OAUTH"
