# Večerní postup 22. 12. 2026 – stav a GO/NO-GO

Zkrácený výtah z `docs/stehovani-na-vps.md` jen pro dnešní večer. Podrobnosti a všechny
příkazy jsou tam - tohle je jen pořadí a aktuální stav, co je a není hotové.

## NO-GO – dnes večer se DNS ani produkce NEPŘEPÍNÁ

Ověřeno right teď (`nslookup` přes 1.1.1.1, `curl` na oba backendy):

| Krok | Stav |
|---|---|
| 0. `api.detskekrucky.cz` v DNS/Render | ✖ **NEEXISTUJE** (NXDOMAIN) - Render custom domain + Forpsi CNAME zatím nezadané |
| Render `detskekrucky1.onrender.com` | ✔ žije (200) |
| 1. Nový VPS založený | ? **nelze ověřit odsud** - žádná IP/SSH klíč v repozitáři (správně, tam nepatří) |
| 2–4. Node/PostgreSQL/nginx/certifikát/služba na VPS | ? totéž - spustit `deploy/vps/overit-stav.sh` přímo na serveru |
| 3. `VPS_HOST`/`VPS_SSH_KLIC`/`VPS_ZNAMY_HOST` v GitHub Secrets | ? nelze ověřit bez přihlášení `gh auth login` k tomuto repozitáři |
| 2.5. Zálohování a zkušební obnova | připraveno `deploy/vps/zkouska-obnovy.sh`, logiku jsem ověřil na testovací DB, na ostrou zálohu ne |

**Důsledek:** větev `vps-prep` (doménová adresa `api.detskekrucky.cz` v kódu) se **nesmí
pushnout**, dokud neplatí krok 0 - jinak by se e-shop/admin/web pokoušely volat adresu,
která nikam nevede, a hodinové sestavení webu by selhalo.

## Co udělat, než půjde pokračovat (mimo tuhle session - vyžaduje přístup, který tu nemám)

1. Render dashboard → Custom Domains → přidat `api.detskekrucky.cz`; Forpsi DNS → CNAME.
2. Počkat na vydaný certifikát, ověřit v prohlížeči.
3. Teprve pak push `vps-prep` do `main` (krok 0 dokončen → bezpečné).
4. Zjistit/sdělit, zda VPS (krok 1) vůbec už existuje - pokud ne, večerní přepnutí (krok 6)
   dnes stejně nepřipadá v úvahu, bez ohledu na DNS.

## Pokud VPS existuje a kroky 1–5 jsou hotové (zjištěné jinde, ne touto session)

Postup krok 6 a Návrat jsou beze změny v `docs/stehovani-na-vps.md` - shrnutí pořadí:

**Přepnutí:** TTL dolů → zastavit Render → `zkouska-obnovy.sh` naposledy (teď už jako
finální Kolo B, cíl přejmenovat na ostrou `dk_app` dle hlavního dokumentu, ne `dk_zkouska`)
→ nasadit backend ze stejného commitu jako Render → DNS `@`/`www`/`api` na IP VPS →
certifikát na webroot → kontrola všech funkcí → Render zůstává vypnutý.

**Rollback (kdykoli předtím i potom):** zastavit VPS backend → záloha `dk_app` →
ověřená obnova na `web-srv-01` → Render Start → DNS zpět → `docs/nasazeni-eet.md` A3
(byl-li mezitím zapnutý produkční EET, zapnout ho i na Renderu zpět).

## Nové nástroje v `vps-prep` (c6d566c a dál)

- `deploy/vps/overit-stav.sh` - spustit NA serveru, jen čte (Node, PostgreSQL, disk,
  ufw, nginx -t, certifikát, služba, SSH klíč nasazení, cron záloh).
- `deploy/vps/zkouska-obnovy.sh <záloha> [cíl]` - izolovaná obnova zálohy do jiné DB
  (jméno musí obsahovat zkouska/test/kopie, nikdy nepřepíše `dk_app`); mechaniku
  (dump → restore → počty řádků, odmítnutí špatného jména) jsem ověřil na testovací DB.
- `deploy/vps/env-zkouska.priklad` - vzor `/etc/detskekrucky/env` pro krok 5: EET
  (`EET_PROSTREDI`, `EET_DOHLED_EMAIL`), Fio (`FIO_SYNC_ZAPNUTO`) a e-maily
  (`RESEND_API_KEY`) prázdné/vypnuté - žádné skutečné heslo uvnitř.
