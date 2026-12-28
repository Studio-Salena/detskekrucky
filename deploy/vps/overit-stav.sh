#!/bin/bash
# Jen ČTE stav serveru pro přípravu stěhování (docs/stehovani-na-vps.md), nic nemění.
# Spouští se ručně na VPS (ne přes GitHub Actions - žádný krok tu nepotřebuje VPS_* tajné údaje).
# Použití: sudo /usr/local/lib/detskekrucky/overit-stav.sh
set -uo pipefail

chyba=0
radek() { printf '%-28s %s\n' "$1" "$2"; }
selhani() { radek "$1" "✖ $2"; chyba=1; }

echo "== Node.js =="
if command -v node >/dev/null; then radek "node -v" "$(node -v)"; else selhani node "nenalezen"; fi

echo "== PostgreSQL =="
if command -v psql >/dev/null; then
  radek "psql --version" "$(psql --version)"
  if sudo -u postgres psql -tAc 'select 1' >/dev/null 2>&1; then radek "spojení" "OK (lokálně, postgres)"
  else selhani PostgreSQL "neběží nebo lokální spojení selhalo"; fi
else selhani psql "nenalezen"; fi

echo "== Disk =="
df -h / /var 2>/dev/null | awk 'NR==1 || /%/'
pouzito=$(df --output=pcent / | tail -1 | tr -dc '0-9')
[ -n "$pouzito" ] && [ "$pouzito" -ge 85 ] && selhani disk "/ je zaplněný z ${pouzito} %"

echo "== Firewall (ufw) =="
if command -v ufw >/dev/null; then
  stav=$(sudo ufw status 2>/dev/null)
  echo "$stav"
  echo "$stav" | grep -q "^Status: active" || selhani ufw "není aktivní"
  echo "$stav" | grep -Eq "22/tcp|OpenSSH" || selhani ufw "chybí pravidlo pro SSH"
else selhani ufw "nenalezen"; fi

echo "== nginx =="
if command -v nginx >/dev/null; then
  sudo nginx -t 2>&1 | tail -2
  sudo nginx -t >/dev/null 2>&1 || selhani nginx "konfigurace neprojde testem"
else selhani nginx "nenalezen"; fi

echo "== Certifikát api.detskekrucky.cz =="
if command -v certbot >/dev/null; then
  sudo certbot certificates 2>/dev/null | grep -A2 "api.detskekrucky.cz" || echo "(certifikát zatím nevydán)"
else selhani certbot "nenalezen"; fi

echo "== Služba detskekrucky =="
# Zachytit výstup do proměnné (ne přímo do roury) - "grep -q" na velkém výstupu umí SIGPIPE
# zdrojový příkaz zabít dřív, než doběhne, a pod "pipefail" by to pak vypadalo jako chyba.
jednotky=$(systemctl list-unit-files 2>/dev/null)
if grep -q '^detskekrucky\.service' <<< "$jednotky"; then
  systemctl is-enabled detskekrucky 2>&1 | sed 's/^/enabled: /'
  systemctl is-active detskekrucky 2>&1 | sed 's/^/active:  /'
else echo "(služba zatím nezavedena - krok 2 ještě neproběhl)"; fi

echo "== SSH klíč nasazení (dk-nasazeni) =="
if [ -f /home/dk-nasazeni/.ssh/authorized_keys ]; then
  grep -c '^command=' /home/dk-nasazeni/.ssh/authorized_keys | xargs -I{} echo "vynucených příkazů: {}"
  grep -v '^command=' /home/dk-nasazeni/.ssh/authorized_keys | grep -v '^#' | grep -v '^$' \
    && selhani ssh-klic "najde se klíč BEZ vynuceného příkazu (bezpečnostní riziko)"
else echo "(authorized_keys pro dk-nasazeni zatím nenastaven - krok 3 ještě neproběhl)"
fi

echo "== Zálohování =="
# Cron úloha může být v osobním crontabu roota, nebo (jako na VPS02/web-srv-01) v /etc/cron.d/.
cron_vystup=$( { sudo crontab -u root -l 2>/dev/null; cat /etc/cron.d/*detskekrucky* 2>/dev/null; } )
if [ -d /etc/detskekrucky ] && grep -Eqi 'zaloh|backup' <<< "$cron_vystup"; then
  radek "cron zálohy" "nalezen"
else echo "(zálohování zatím nezřízeno - krok 2.5)"; fi

echo
[ "$chyba" -eq 0 ] && echo "VÝSLEDEK: bez nalezených problémů (co je zavedeno)." \
  || { echo "VÝSLEDEK: NĚKTERÉ KONTROLY SELHALY (viz ✖ výše)."; exit 1; }
