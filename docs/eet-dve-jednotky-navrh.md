# Návrh: dvě evidenční jednotky EET (prodejna 113341, e-shop 712161)

Stav: **jen návrh, nic neimplementováno.** Reaguje na zjištění, že `lib/eetKonfigurace.js`
dnes čte jedinou `EET_ID_PROVOZ`/`EET_ID_POKL` pro celou aplikaci – `lib/eetUdalosti.js` ji
použije stejně pro prodejnu i e-shop. Mapování níže vychází z toho, **kde a jak byla tržba
skutečně přijata**, ne jen z toho, že zdroj je `objednavka` vs `prodej`.

**Upřesnění (klíčové pravidlo):** objednávka založená v e-shopu, ale uhrazená až na pokladně
(osobní odběr + platba na prodejně), patří pod jednotku **prodejny** (113341) – rozhoduje
výhradně **místo skutečného přijetí platby**, nikdy původ/vznik objednávky. `zdroj_typ`
zůstává `objednavka`, mění se jen to, podle čeho se volí jednotka (viz tabulka níže, řádek 2).

Tento návrh **neřeší a nemění, zda platba vůbec podléhá evidenci EET** – žádné stávající
pravidlo pro to (`eet_pravidlo`, „darovaný kredit = nevyřešeno“, „e-shop a platba na dálku se
neevidují“, zákaz kontaktní platby mimo prodejnu apod., `docs/eet-rozhodnuti.md`) se netýká.
Mapuje se jen **jednotka u událostí, které se evidují beze změny už dnes**.

## Klíčové zjištění: signál už z větší části existuje

`evidence.zapsatPlatbu` dnes u každé platby ukládá `kontaktni` (true = peníze přijaty osobně
„u pultu“, false = na dálku) a `okolnosti` (`'osobni_odber' | 'eshop' | 'prodejna'`) – zavedeno
kvůli pravidlu „kontaktní platba se smí zapisovat jen tam, kde proběhla“ (`docs/eet-rozhodnuti.md`).
`lib/eetUdalosti.js` tyto řádky `platby` už při skládání události načítá. Mapování jednotky
tedy může být jen **čtení existujícího `kontaktni`**, ne nová klasifikace:

- `kontaktni = true` → **prodejna** (113341)
- `kontaktni = false` → **e-shop** (712161)

Pro `darkove_poukazy` navíc existuje `vydano_prodej_id` (vazba na `prodejna_prodeje`) –
NULL = vydáno přes e-shop, vyplněno = vydáno u pultu. Druhý nezávislý signál pro stejný závěr.

## Pravidla podle typu zdroje

| `zdroj_typ` | Jednotka | Odvozeno z |
|---|---|---|
| `prodej` (pokladna), `vymena` | prodejna | vždy fyzicky v obchodě |
| `objednavka`, platba `na_prodejne` + `doprava='osobni_odber'`, převzato u pultu | prodejna | `platby.kontaktni=true` (`okolnosti='osobni_odber'`) |
| `objednavka`, platba převodem/kartou online, dobírka | e-shop | `platby.kontaktni=false` |
| `poukaz` nabití/čerpání u pultu | prodejna | `vydano_prodej_id` vyplněno nebo `kontaktni=true` |
| `poukaz` koupě/doplatek v e-shopu, platba na dálku | e-shop | `vydano_prodej_id` NULL, `kontaktni=false` |
| `volna` (banka, Fio) | e-shop | peníze vždy přišly na dálku (bankovní platby jsou `kontaktni=false` z principu) |
| `vratka` / oprava (`opravuje_id` vyplněno) | **stejná jako opravovaná událost** | nikdy nepřepočítávat – viz níže |

## Oprava/storno dědí jednotku (nikdy nepočítat znovu)

Oprava musí mít stejnou evidenční jednotku jako tržba, kterou opravuje (požadavek DIS+ i
`CLAUDE.md`: „storno nejvýš jednou“). `zalozitUdalost` při `duvod`/`opravuje_id` proto
jednotku nevyhodnocuje nově – přebere `id_provoz`/`id_pokl` z řádku `eet_udalosti`, na který
se oprava váže. Platí i pro vrácení peněz za poukaz vyplacené jinde, než byl poukaz koupen
(viz nejasné případy).

## Opakované odesílání – žádný přepočet

Jednotka se počítá **jen jednou, při založení události** (`zalozitUdalost`). Fronta
(`lib/eetFronta.js`) při retry vytváří nové UUID zprávy, ale `id_provoz`/`id_pokl` čte z už
uloženého řádku `eet_udalosti` – pole jsou v `NEMENNE` a chráněná DB triggerem už dnes.
Nová mapovací funkce se tedy nikdy nevolá podruhé nad stejnou událostí; to platí beze změny.

## Nejasné případy (právně/provozně, neřešit teď kódem)

1. **Osobní odběr s platbou PŘEDEM online** (ne na prodejně) – peníze přijaty na dálku,
   zboží fyzicky vyzvednuto v prodejně. Návrh řadí k e-shopu (rozhoduje přijetí platby, ne
   předání zboží) – **výklad nedoložený**, ověřit s poradkyní/FS.
2. **Dobírka** – peníze inkasuje dopravce a připisuje hromadně/se zpožděním
   (`dobirky_vyuctovani`). Okamžik a místo „přijetí" tržby pro EET (datum skutečného vzniku
   podle DIS+, ne datum zúčtování přepravcem) – **nedoloženo**.
3. **Vratka poukazu** koupeného v jedné jednotce, peníze vyplacené hotově v druhé (např.
   koupeno v e-shopu, vráceno u pultu) – dědění „jednotka podle koupě" vs. „jednotka podle
   místa výplaty" je v napětí; návrh drží první variantu, ale nejasné.
4. **Darovaný/nedoložený kredit** u pultu z poukazu koupeného online – `eet_pravidlo nevyreseno`
   zůstává beze změny, tímto návrhem neřešeno.
5. **Dávková událost přes `zdroje` v `zaznamenat`** (víc zdrojů v jedné události) – pokud by
   kdy smísila platby s různým `kontaktni`, pravidlo jednoznačnou odpověď nedává; navrhuje se
   to v `zalozitUdalost` odmítnout (chyba konfigurace), ne hádat.

## Navrhované minimální změny

**Konfigurace** (`lib/eetKonfigurace.js`):
- Nové `EET_ID_PROVOZ_ESHOP`, `EET_ID_POKL_ESHOP` vedle stávajících (ty zůstávají = prodejna).
  Chybí-li `_ESHOP` varianta, použije se jednotka prodejny pro vše (zpětná kompatibilita,
  dnešní stav beze změny chování). EIČ a certifikát zůstávají společné pro obě jednotky.
- `nacist()` vrátí `{ ..., jednotky: { prodejna: {idProvoz, idPokl}, eshop: {idProvoz, idPokl} } }`.

**Kód** (`lib/eetUdalosti.js`):
- Nová čistá funkce `urcitJednotku(ctx)` (bez vedlejších účinků, snadno testovatelná) – vstup:
  `zdroj_typ`, `kontaktni` (z načtených `platby`), `vydano_prodej_id` (u poukazu),
  `opravovanaUdalost` (u storna). Volá se **jen** v `zalozitUdalost` při založení nové události.
- `zalozitUdalost`: místo `k.idProvoz/k.idPokl` použije `urcitJednotku(...)` výsledek.
- Dávková `zaznamenat` s nejednotným `kontaktni` napříč zdroji → vyhodit `ChybaEvidence`
  (nehádat, bod 5 výše).

**Testy** (nové, cílené):
- `urcitJednotku`: tabulka případů z pravidel výše (prodej, osobní odběr na prodejně, osobní
  odběr s platbou online, dobírka, poukaz u pultu/v e-shopu, storno dědí z `opravuje_id`).
- Retry fronty nad existující událostí: jednotka se nepřepočítá (stejná hodnota po 2. pokusu).
- Zpětná kompatibilita bez `_ESHOP` proměnných: vše spadne na jednotku prodejny jako dnes.

## Co se neměnit

- Schéma a trigger `eet_udalosti` (`NEMENNE`, zákaz změny/smazání) – beze změny.
- Žádný přepočet u existujících (už založených) událostí – mapování je vstup jen pro nové.
- `EET_PROSTREDI`, certifikát, fronta, dohled – mimo rozsah tohoto návrhu.
