# Rotace SSH klíče k web-srv-01 BEZ ztráty přístupu. Starý klíč se NEODEBÍRÁ (to je samostatný krok po ověření).
# Spouští majitelka v PowerShellu; passphrase se zadává na klávesnici, nikam se neukládá.
$ErrorActionPreference = 'Stop'
$klic = "$HOME\.ssh\id_ed25519_dk_2026"
if (-not (Test-Path $klic)) { ssh-keygen -t ed25519 -a 100 -f $klic -C "dk-2026-12" }
# 1) přidat veřejnou část (starý klíč zůstává v authorized_keys) – spojení zatím vede starým klíčem
$pub = (Get-Content "$klic.pub" -Raw).Trim()
ssh web-srv-01 "grep -qxF '$pub' /root/.ssh/authorized_keys || echo '$pub' >> /root/.ssh/authorized_keys; wc -l < /root/.ssh/authorized_keys"
# 2) ověřit přihlášení NOVÝM klíčem v nové relaci (původní okno nechat otevřené)
ssh -i $klic -o IdentitiesOnly=yes -o BatchMode=no web-srv-01 "echo 'nový klíč funguje'; ssh-keygen -lf /root/.ssh/authorized_keys | cut -d' ' -f2"
# 3) Teprve potom ručně: v ~/.ssh/config u 'Host web-srv-01' nastavit IdentityFile na nový klíč a IdentitiesOnly yes,
#    ověřit zálohy / Rezzum / další automatizace. Odebrání starého klíče (řádek v authorized_keys) a smazání
#    starého soukromého klíče je až poslední, samostatně schválený krok.
