#!/bin/bash
# Nasadí backend z GitHubu (veřejný repozitář) a restartuje službu detskekrucky.
# Použití: nasadit-backend.sh origin/main | <sha>
#
# /opt/detskekrucky/
#   repo/                 klon repozitáře (jen pro fetch + archive)
#   vydani/<sha>/         rozbalený kód + node_modules (posledních 5)
#   aktualni -> vydani/<sha>   (WorkingDirectory služby)
#
# Když nová verze do 90 s neodpoví, vrátí se odkaz na předchozí vydání a služba se
# restartuje znovu. POZOR (docs/nasazeni-eet.md A3): pokud už nová verze stihla zapsat
# do DB, návrat starší verze nemusí být bezpečný – skript proto vrací jen verzi, která
# vůbec nenaběhla, a vždy skončí chybou, aby se na to přišlo.
set -euo pipefail

APP=/opt/detskekrucky
PONECHAT=5
ref="${1:-origin/main}"

cd "$APP/repo"
git fetch --quiet --prune origin
sha="$(git rev-parse --verify "${ref}^{commit}")"
cil="$APP/vydani/$sha"

if [ ! -d "$cil" ]; then
  tmp="$(mktemp -d "$APP/vydani/.prijem-XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT
  git archive "$sha" | tar -x -C "$tmp"
  (cd "$tmp" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
  chmod -R a+rX "$tmp"
  mv "$tmp" "$cil"
  trap - EXIT
fi

predchozi="$(readlink -f "$APP/aktualni" 2>/dev/null || true)"
prepnout() { ln -sfn "$1" "$APP/aktualni.tmp" && mv -T "$APP/aktualni.tmp" "$APP/aktualni"; }

odpovida() {
  for _ in $(seq 1 45); do
    if curl -fsS --max-time 3 http://127.0.0.1:3000/ >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

prepnout "$cil"
sudo /usr/bin/systemctl restart detskekrucky
if odpovida; then
  echo "Backend nasazen: $sha"
else
  echo "Nová verze $sha neodpověděla do 90 s." >&2
  if [ -n "$predchozi" ] && [ "$predchozi" != "$(readlink -f "$cil")" ]; then
    echo "Vracím předchozí vydání $(basename "$predchozi")." >&2
    prepnout "$predchozi"
    sudo /usr/bin/systemctl restart detskekrucky
  fi
  exit 1
fi

# Úklid: nechat posledních N vydání podle času, aktuální nikdy
ls -1dt "$APP"/vydani/*/ 2>/dev/null | tail -n +"$((PONECHAT + 1))" | while read -r stare; do
  [ "$(readlink -f "$APP/aktualni")" = "$(readlink -f "$stare")" ] || rm -rf "$stare"
done
