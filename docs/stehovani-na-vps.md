# Stěhování webu a backendu na Forpsi VPS

Stav 29. 12. 2026: **Stěhování DOKONČENO** (Krok 0–6 provedeny najednou, bez mezikroku s Render
custom domain). Produkce běží na VPS02 (`web-srv-02`, `80.211.83.156`): systemd `detskekrucky`,
nginx s HTTPS (Let's Encrypt, automatická obnova přes webroot ověřena `--dry-run`), vlastní
PostgreSQL `dk_app` (ověřená obnova ze zálohy pořízené po zastavení Renderu – všech 57 tabulek
a finanční součty sedí přesně se zdrojem, žádný zápis mezi zmrazením a zálohou). DNS u Forpsi:
`detskekrucky.cz` / `www` / `api` → VPS02. **Render zastavený, úmyslně ponechaný** jako záloha pro
rychlý návrat (viz Návrat níže) – nemazat bez pokynu. GitHub Pages osiřelé (`static.yml` dál běží,
čte z vypnutého Renderu, nasazuje na doménu, kam DNS už nemíří – neškodné, ke zrušení v Kroku 7).
Hodinová aktualizace webu/feedu zatím přes vlastní cron na VPS02
(`/usr/local/lib/detskekrucky/aktualizovat-web-vps02.sh`), dokud `vps-web.yml`/`vps-backend.yml`
nejsou na `main`. EET/Fio zůstávají VYPNUTÉ i po stěhování. Hesla ani klíče sem nepatří.

Dřív: web = GitHub Pages, backend = Render, databáze = PostgreSQL v Dockeru na sdíleném
serveru `web-srv-01` (tam běží i Rezzum a Studio Salena) – zůstává zapnutá, jen pro čtení
(`default_transaction_read_only=true`), jako zdroj pro případný návrat.
**Cíl: vlastní SAMOSTATNÝ VPS jen pro Dětské krůčky** – web, backend, PostgreSQL i
zálohování na jednom novém stroji, nezávisle na `web-srv-01`. **REZZUM se nikde neupravuje
ani nepřesouvá** – zůstává na `web-srv-01` beze změny.

## Princip

- Všechny stránky, e-maily i sestavení webu volají backend přes **`https://api.detskekrucky.cz`**
  (hlídá `test/adresa-api.test.js`). Nejdřív tahle adresa vede na Render, při stěhování se jen
  přepne DNS na nový VPS.
- **Databáze se STĚHUJE** (nový VPS má vlastní lokální PostgreSQL, ne spojení na `web-srv-01`) –
  proto nejde o souběžný provoz nad stejnými daty jako dřív u sdíleného serveru. Platí jedno
  pravidlo: **v jednu chvíli smí zapisovat jen jedna databáze** – stará (Render → `web-srv-01`)
  nebo nová (VPS), nikdy obě zároveň. Přenos dat = krok 2.5, jednorázově, v okně bez zápisů.
- Web dostává stejný zkontrolovaný `_site/` jako GitHub Pages (`.github/workflows/vps-web.yml`).
  Workflow Pages (`static.yml`) dál nemá přístup k žádným tajným údajům.

Soubory pro server: `deploy/vps/`

| Soubor | Kam na server |
|---|---|
| `detskekrucky.service` | `/etc/systemd/system/detskekrucky.service` |
| `nginx-detskekrucky.conf` | `/etc/nginx/sites-available/detskekrucky` |
| `nasazeni.sh`, `prevzit-web.sh`, `nasadit-backend.sh` | `/usr/local/lib/detskekrucky/` (755, root) |

## Krok 0 – adresa api.detskekrucky.cz na Render (PŘED pushem změny adres)

Kód s novou adresou se **nesmí nasadit dřív**, než adresa funguje – jinak e-shop a admin
nenajdou backend a hodinové sestavení webu selže (web by zůstal na poslední verzi).

1. Render → služba `detskekrucky1` → Settings → Custom Domains → Add `api.detskekrucky.cz`.
2. Forpsi DNS: `api` CNAME `detskekrucky1.onrender.com.` (TTL 300).
3. Počkat, až Render ukáže certifikát jako vydaný, a ověřit v prohlížeči
   `https://api.detskekrucky.cz/` → „API funguje“.
4. Teprve potom push. Ověřit e-shop, admin (přihlášení), otevírací dobu na webu a běh
   workflow Pages.

Rezervační e-maily odeslané před tímto krokem mají odkaz na zrušení přes `onrender.com` –
fungují, dokud běží Render.

## Krok 1 – nový samostatný VPS (čistý stroj, jen Dětské krůčky)

Nový server u Forpsi, nic na něm zatím neběží – žádné sdílení, žádný ohled na Rezzum ani
Studio Salena (ty zůstávají na `web-srv-01` beze změny, tenhle krok se jich netýká).

```bash
sudo apt update && sudo apt upgrade -y
sudo ufw allow OpenSSH; sudo ufw allow 80,443/tcp; sudo ufw --force enable
sudo apt install -y nginx postgresql certbot python3-certbot-nginx
node -v; certbot --version
```

PostgreSQL běží lokálně na tomto VPS (ne spojení na `web-srv-01`) – vlastní instance, vlastní
role, vlastní data od první instalace.

## Krok 2 – instalace backendu

1. **Node**: stejná hlavní verze jako na Renderu (log nasazení „Using Node.js version“), jinak
   aktuální LTS (NodeSource). Kvůli `bcrypt` i `build-essential`.
2. **Uživatelé**: `detskekrucky` (spouští backend, bez shellu) a `dk-nasazeni` (jen nasazení):
   ```bash
   sudo useradd --system --no-create-home --shell /usr/sbin/nologin detskekrucky
   sudo useradd --create-home --shell /bin/bash dk-nasazeni
   sudo mkdir -p /opt/detskekrucky/vydani /var/www/detskekrucky/web/vydani /etc/detskekrucky/eet /usr/local/lib/detskekrucky
   sudo chown -R dk-nasazeni: /opt/detskekrucky /var/www/detskekrucky/web
   sudo -u dk-nasazeni git clone https://github.com/Studio-Salena/detskekrucky.git /opt/detskekrucky/repo
   sudo install -m 755 -o root -g root deploy/vps/*.sh /usr/local/lib/detskekrucky/
   ```
   Skripty patří rootovi mimo adresáře `dk-nasazeni` – klíč nasazení je tak nemůže přepsat
   a vynucený příkaz nejde obejít. `dk-nasazeni` vlastní jen kód, vydání a odkaz `aktualni`.
3. **Proměnné**: `/etc/detskekrucky/env` (root, 600) – opsat VŠECHNY proměnné z Render →
   Environment. Hodnoty zadává majitelka přímo na serveru, nikdy přes chat. Rozdíly oproti Renderu:
   - `DATABASE_URL` → **nová lokální DB na tomto VPS** (`127.0.0.1`, čerstvá role/heslo – NE
     stejné heslo jako na `web-srv-01`, nový stroj = nová rotace),
   - `EET_CERT_PEM=/etc/detskekrucky/eet/eet-cert.pem`, `EET_KLIC_PEM=/etc/detskekrucky/eet/eet-klic.pem`
     (soubory root:detskekrucky 640, kopie z `C:\EET-certifikaty\Detske krucky` přes `scp`),
   - `HOST`, `PORT`, `NODE_ENV` nastavuje služba, do env nepatří.
   - Při zkušebním provozu (krok 5, proti ROZJEZDOVÉ kopii dat) mít EET proměnné stejné jako
     Render, ale vypnuté (`EET_PROSTREDI` prázdné) – zkušební data se nesmí poslat na FS.
4. **Služba**: zkopírovat `detskekrucky.service`, `sudo systemctl daemon-reload && sudo systemctl enable detskekrucky`.
5. **Restart pro nasazení**: `/etc/sudoers.d/detskekrucky` (přes `visudo -f`):
   `dk-nasazeni ALL=(root) NOPASSWD: /usr/bin/systemctl restart detskekrucky`
6. **První nasazení ručně**: `sudo -u dk-nasazeni /usr/local/lib/detskekrucky/nasadit-backend.sh origin/main`
   → `curl http://127.0.0.1:3000/` a `journalctl -u detskekrucky -n 50` (startovní migrace OK).

Pozor: kdyby VPS a Render startovaly současně s novou migrací, mohly by si překážet. Proto
`vps-backend.yml` zatím jen ručně, spouštět až po doběhnutí nasazení na Renderu.

## Krok 2.5 – přenos databáze (DVĚ kola: zkušební a finální)

Postup zálohy/obnovy je stejný jako `docs/zalohy-serveru.md` (`pg_dump`/`pg_restore`,
šifrování pro přenos), jen cíl je nový VPS. **Zálohování na novém VPS se zřizuje hned v
tomto kroku** – vlastní `cron`, vlastní šifrovací heslo, vlastní kopie mimo server (ne
sdílené s `web-srv-01`); staré zálohy na `web-srv-01` zatím zůstávají běžet beze změny.

**Kolo A – zkušební kopie (pro krok 5, NE ostrá data):** `pg_dump` z `web-srv-01` → obnovit
do nové DB na VPS pod jiným jménem (`dk_zkouska`). Backend v kroku 5 běží jen proti ní –
cokoli se tam zkusí (objednávka, prodej), je zahozeno před kolem B, nikdy se neslučuje
se skutečnými daty.

**Kolo B – finální přenos (těsně před krokem 6, viz tam bod 1–3) – ÚPLNÁ záloha celé DB a
její ověřená obnova, žádná dílčí kontrola jedním sloupcem:**
1. Zastavit Render (ne jen Suspend – `systemctl`/dashboard „Stop“), tím **jedním krokem**
   se zastaví i všichni pozaďoví workeři (EET fronta/dohled, uvolňování rezervací, bankovní
   sync) – běží ve stejném procesu, žádný zvlášť zastavovat netřeba.
2. Ověřit, že už nepřibývají nové řádky (orientačně, ne jako jediný důkaz úplnosti).
3. `pg_dump --format=custom` **celé** databáze z `web-srv-01` (žádný výběr tabulek) → uložit
   kontrolní součet (`sha256sum`) zálohy → `scp` na VPS.
4. **Ověřená obnova**: `pg_restore --list` na záloze (archiv je čitelný a kompletní), pak
   `pg_restore` do čisté, prázdné `dk_app` (ne do `dk_zkouska`). Po obnově porovnat se zdrojem
   přes `information_schema.tables` **všechny** tabulky (ne jen vybrané klíčové) – počet řádků
   každé tabulky musí sedět přesně; navíc zkusmo ověřit pár referenčních záznamů obsahem
   (ne jen počtem). Jakýkoli nesoulad = krok 6 se nepokračuje, řeší se příčina.

Od tohoto okamžiku je `web-srv-01` DB **jen pro čtení** (Render zastavený) až do kroku 6.
Záloha z bodu 3 (celá DB, se součtem) se uchovává nedotčená – je to zdroj pro rollback níže.

## Krok 3 – klíč pro GitHub Actions

1. Na svém počítači: `ssh-keygen -t ed25519 -f dk-nasazeni -N "" -C github-actions`.
2. Na server do `/home/dk-nasazeni/.ssh/authorized_keys` (vynucený příkaz, žádný shell):
   `command="/usr/local/lib/detskekrucky/nasazeni.sh",restrict ssh-ed25519 AAAA... github-actions`
3. GitHub → repozitář → Settings → Secrets and variables → Actions:
   - `VPS_HOST` = IP serveru,
   - `VPS_SSH_KLIC` = obsah soukromého souboru `dk-nasazeni` (pak ho z počítače smazat),
   - `VPS_ZNAMY_HOST` = řádek z `ssh-keyscan -t ed25519 <IP>` – otisk porovnat
     s `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` na serveru.
4. Ověřit: Actions → „Deploy web to VPS“ → Run workflow; „Deploy backend to VPS“ → Run workflow.

## Krok 4 – nginx a certifikát

Certifikát pro `detskekrucky.cz`, `www` a `api` se před přepnutím DNS nedá ověřit přes web
(domény ještě vedou jinam). Proto **první vydání přes DNS** (jednorázově, TXT záznamy u Forpsi):

```bash
sudo certbot certonly --manual --preferred-challenges dns \
  -d detskekrucky.cz -d www.detskekrucky.cz -d api.detskekrucky.cz
```

Certbot ukáže hodnoty `_acme-challenge` – majitelka je zadá v DNS Forpsi, po ověření je smaže.
Po přepnutí DNS (krok 6) se obnova převede na automatickou (webroot).

Pak `nginx-detskekrucky.conf` → `sites-available`, odkaz do `sites-enabled`,
`sudo mkdir -p /var/www/letsencrypt`, `sudo nginx -t && sudo systemctl reload nginx`.
`nginx -t` musí projít i s konfigurací Rezzumu – jinak nic nenačítat.

## Krok 5 – zkouška před přepnutím (proti ZKUŠEBNÍ kopii dat, ne ostré)

Backend na VPS teď běží proti `dk_zkouska` (krok 2.5, kolo A) – **ne** proti ostré databázi.
Nejde tedy o souběžný provoz nad stejnými daty (to by u dvou oddělených DB znamenalo riziko
rozjetí), ale o zkoušku na oddělené kopii; živý provoz pořád jede jen na Renderu.

Na zkušebním počítači do `C:\Windows\System32\drivers\etc\hosts` (jako správce):

```
<IP VPS>  www.detskekrucky.cz
<IP VPS>  api.detskekrucky.cz
<IP VPS>  detskekrucky.cz
```

Tenhle počítač pak vidí jen VPS (se zkušební DB), zákazníci dál Render a GitHub Pages se
skutečnou DB. Cokoli se tu zapíše, zůstane jen ve `dk_zkouska` a kolo B ho přepíše.

- [ ] web: úvod, kategorie, produkt, otevírací doba, 404, `detskekrucky.cz` → `www`
- [ ] e-shop: katalog, filtry, košík až po souhrn objednávky (dokončit jen zkušební a zrušit)
- [ ] admin: přihlášení, objednávky, nahrání fotky (víc fotek najednou), reporty
- [ ] pokladna: otevřít, zkušební tisk účtenky (prodej nedokončovat)
- [ ] e-mail: admin → 🧪 Zkušební e-mail
- [ ] dopravci: výběr výdejního místa Zásilkovna / PPL / GLS v objednávce
- [ ] EET: `node scripts/eet-playground.js` z adresáře vydání na serveru (Playground)
- [ ] mobilní sken (kamera = HTTPS)
- [ ] `journalctl -u detskekrucky` bez chyb, `systemctl restart detskekrucky` → naběhne

Po zkoušce řádky z `hosts` smazat.

## Krok 6 – přepnutí (při zavřené prodejně)

1. Den předem: TTL u `@`, `www` a `api` v DNS Forpsi snížit na 300.
2. **Zastavit Render** (krok 2.5, kolo B, bod 1) – odteď žádný zápis na staré straně,
   žádní duplicitní workeři. Render Auto-Deploy **Off** (zůstává vypnutý, i jako záloha).
3. Provést kolo B (krok 2.5): finální `pg_dump`/`pg_restore` na VPS do ostré `dk_app`,
   ověřit počty řádků a zapsat watermark `MAX(id)` – teprve POTOM pokračovat.
4. Nasadit backend na VPS ze stejného commitu, jaký běžel na Renderu, s `DATABASE_URL`
   na `dk_app` (ne `dk_zkouska`!). `curl http://127.0.0.1:3000/`, `journalctl` bez chyb.
5. DNS Forpsi:
   - `@` A → IP VPS (smazat záznamy GitHub Pages `185.199.108.153`, `185.199.110.153`),
   - `www` CNAME `studio-salena.github.io` → smazat, místo něj `www` A → IP VPS,
   - `api` CNAME `detskekrucky1.onrender.com` → smazat, místo něj `api` A → IP VPS.
   E-mailové záznamy (MX, SPF, DKIM, DMARC, `send`, `resend._domainkey`) se NEMĚNÍ.
6. Po rozšíření DNS převést obnovu certifikátu na webroot:
   `sudo certbot certonly --webroot -w /var/www/letsencrypt --cert-name detskekrucky.cz -d detskekrucky.cz -d www.detskekrucky.cz -d api.detskekrucky.cz --force-renewal`
   a ověřit `sudo certbot renew --dry-run`.
   Do `vps-backend.yml` přidat `push: branches: ["main"]`.
7. **Kontrola všech funkcí po přesunu** – stejný seznam jako v kroku 5 (bez úprav `hosts`,
   teď už naostro, proti `dk_app`), navíc Účetnictví → 🔎 Kontrola plateb a `journalctl`
   bez chyb po několika hodinách provozu.
8. **Render zůstává zastavený** (ne jen Suspend) po celou dobu od bodu 2 dál – dokud zůstává
   vypnutý, nemůže vzniknout druhá zapisující databáze. Nerestartovat ho „jen tak na zkoušku“.

## Krok 6.5 – po přesunu: produkční EET a později Fio

- [ ] **EET produkce** – teprve TEĎ, na VPS: `docs/nasazeni-eet.md` fáze B (proměnné
  v `/etc/detskekrucky/env`, certifikát ze stejné cesty jako krok 2). Dokud byl EET vypnutý
  na obou, nic se neevidovalo; fronta je bezpečná i pro souběh dvou procesů, ale identitu
  a certifikát mít na VPS přesně jako měl Render.
- [ ] Po zapnutí ověřit jednu skutečnou tržbu v Kontrole plateb a dohled (`lib/eetDohled.js`).
- [ ] **Fio banka (`docs/banka-fio.md`)** – modul zůstává `FIO_SYNC_ZAPNUTO` vypnutý po celé
  stěhování i po něm; aktivovat samostatně, až později, nezávisle na migraci (jen token
  a účet v `/etc/detskekrucky/env` na VPS, žádná vazba na DNS přepnutí).

## Návrat (rollback – ÚPLNÁ záloha aktuální DB a její ověřená obnova, ne dílčí export podle id)

Po kroku 6 je jediným zdrojem pravdy VPS `dk_app` (obsahuje i vše zapsané po přepnutí).
Návrat proto NENÍ jen přesměrování DNS a NENÍ dílčí dosyp „novějších řádků“ podle watermarku –
je to stejný postup jako Kolo B, jen opačným směrem, s celou databází:

1. **Zastavit VPS backend** (`systemctl stop detskekrucky`) – od teď se nikde nezapisuje.
   V žádný okamžik nesmí běžet zápis na obou stranách zároveň.
2. Pro jistotu zálohovat i dosavadní `web-srv-01` DB stranou pod jiným jménem (nemaže se,
   jen kdyby obnova v bodě 4 selhala, je čím se vrátit).
3. **Úplná záloha** celé `dk_app` z VPS: `pg_dump --format=custom` celé databáze →
   kontrolní součet (`sha256sum`) → `scp` na `web-srv-01`.
4. **Ověřená obnova**: `pg_restore --list` na záloze, pak obnovit do čisté DB na `web-srv-01`
   (nahrazuje, ne slučuje s tím, co tam zůstalo od zastavení). Po obnově porovnat přes
   `information_schema.tables` počty řádků všech tabulek se zdrojem (`dk_app`) a zkusmo
   ověřit pár záznamů obsahem – stejná důkladnost jako v kroku 2.5, ne jen jeden sloupec.
5. Render → Start (ne „Resume“ ze Suspendu – byl úplně zastavený), Auto-Deploy zapnout.
6. DNS vrátit na stav před krokem 6 (Pages IP pro `@`, `www` CNAME zpět na
   `studio-salena.github.io`, `api` CNAME zpět na `detskekrucky1.onrender.com`), počkat na TTL.
7. VPS backend nechat zastavený, dokud se neřeší příčina – nespouštět „na zkoušku“ souběžně.

Pozor na `docs/nasazeni-eet.md` A3: na Renderu musí být **stejná nebo novější** verze kódu,
jaká běžela na VPS. Pokud byl mezitím zapnutý produkční EET (krok 6.5), při návratu na Render
ho tam zapnout taky (jinak tržby přestanou evidovat) – identita a certifikát stejné jako na VPS.

## Krok 7 – úklid (asi týden po otevření prodejny)

- Render: po pozastavení v kroku 6 teď (po ověřeném běhu na VPS) smazat; zrušit placený plán.
- GitHub Pages: Settings → Pages → vypnout; ze `static.yml` udělat jen ruční běh, nebo smazat.
- **Stará DB na `web-srv-01` je teď samostatná, nepoužívaná kopie** (data i Render přesunuty
  pryč, Rezzum ji nesdílí). Nejdřív jen zúžit firewall na `127.0.0.1` (žádná veřejná IP), beze
  smazání – zůstává jako poslední záchrana pro návrat výše. Teprve až VPS běží stabilně
  dost dlouho (ne při otevření prodejny, později, na pokyn), ji `pg_dump` zazálohovat
  stranou a kontejner/data na `web-srv-01` smazat úplně.
- `CLAUDE.md`, `docs/nasazeni-webu.md`, `docs/nasazeni-eet.md` (Secret Files → `/etc/detskekrucky/eet`)
  přepsat na nový stav.
