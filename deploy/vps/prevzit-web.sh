#!/bin/bash
# Převezme sestavený web (_site/ jako tar.gz na stdin) a atomicky ho zveřejní.
# Volá ho nasazeni.sh (příkaz "web") z GitHub Actions po sestavení a kontrolách
# (scripts/web/sestavit-web.js) – na server jde jen to, co by šlo na GitHub Pages.
#
# /var/www/detskekrucky/web/
#   vydani/<čas>/   jednotlivá vydání (posledních 10)
#   aktualni -> vydani/<čas>   (nginx root)
# Návrat: ln -sfn vydani/<starší> aktualni.tmp && mv -T aktualni.tmp aktualni
set -euo pipefail

KOREN=/var/www/detskekrucky/web
PONECHAT=10
cas="$(date -u +%Y%m%d-%H%M%S)"
cil="$KOREN/vydani/$cas"

mkdir -p "$KOREN/vydani"
tmp="$(mktemp -d "$KOREN/vydani/.prijem-XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

# Jen běžné soubory a adresáře, bez absolutních cest a odkazů
tar -xzf - -C "$tmp" --no-same-owner --no-same-permissions
if find "$tmp" -type l | grep -q .; then echo "Balíček obsahuje symbolický odkaz – odmítnuto" >&2; exit 1; fi

# Stejná minimální kontrola jako sestavení: hlavní stránky musí existovat
for f in index.html eshop.html 404.html; do
  [ -s "$tmp/$f" ] || { echo "V balíčku chybí $f – odmítnuto, web zůstává" >&2; exit 1; }
done

chmod -R a+rX "$tmp"
mv "$tmp" "$cil"
trap - EXIT

ln -sfn "vydani/$cas" "$KOREN/aktualni.tmp"
mv -T "$KOREN/aktualni.tmp" "$KOREN/aktualni"
echo "Web zveřejněn: $cas"

# Úklid starých vydání (aktuální nikdy)
ls -1d "$KOREN"/vydani/2* 2>/dev/null | sort | head -n -"$PONECHAT" | while read -r stare; do
  [ "$(readlink -f "$KOREN/aktualni")" = "$(readlink -f "$stare")" ] || rm -rf "$stare"
done
