# Riziko: přiřazení volné platby z dřívějšího dne (poukaz z e-shopu)

**Problém.** Uzávěrky (den, měsíc, rok) se neukládají ani nezamykají – při každém tisku se
přepočítají z dokladů. Úhrada poukazu z e-shopu vystaví účtenku s datem přijetí peněz. U volné
platby z dřívějšího dne by tedy nový tisk už uzavřeného dne ukázal jiné číslo než dřív.

**Dočasné opatření.** `POST /api/poukazy/:id/platba` s `platba_id` vrátí 409, pokud jde o poukaz
z žádosti z e-shopu a platba byla přijata před dneškem (český čas). Nic se nezapíše, poukaz
zůstane `ceka_na_platbu`. Platbu nezapisovat znovu (vznikla by dvojí platba).

**Návrh řešení (neimplementováno).** Ponechat datum přijetí peněz, ve stejné transakci zapsat
doplnění do `prodejna_opravy` a v uzávěrkách ukázat původní součet, dodatečně doplněné účtenky
a opravený součet. Postup potvrdit s účetní. Potom blokaci odstranit.
