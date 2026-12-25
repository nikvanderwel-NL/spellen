# 30 Seconds

Nederlandstalige webversie van het partyspel **30 Seconds**: leg in 30 seconden zoveel mogelijk van de 5 begrippen op je kaart uit aan je team. Draait op de hoofdserver in de root van deze repository, onder `/30-seconds` (zie de [README in de root](../README.md)).

## Zo werkt het in de app

- **Kamer:** één speler maakt een kamer en kiest de kaarten. De anderen doen mee via de 5-cijferige code, de link of de QR-code (`/30-seconds/12345`).
- **Kaarten kiezen bij het aanmaken:** *Standaardkaarten*, *Standaard + kinderkaarten* of *Alleen kinderkaarten*. De host kan dit in de wachtkamer nog aanpassen.
- **Teams:** 2 tot 4 teams. Nieuwe spelers komen automatisch in het kleinste team; tik op een team om te wisselen of laat de host husselen. Per team is minstens één telefoon nodig. Wie geen telefoon heeft, raadt gewoon mee.
- **Beurt:** de teams zijn om de beurt en binnen een team wisselt de uitlegger. Alleen de uitlegger ziet de kaart en tikt geraden begrippen aan. Tegenstanders kijken (instelbaar) live mee om te controleren.
- **Timer:** de server bepaalt wanneer de tijd om is, zodat alle telefoons tegelijk stoppen (met piepjes, trillen en een pop-up).
- **Kamercode:** blijft tijdens het spel bovenaan staan (tik erop om de link te delen), zodat iemand die eruit is gegaan weer kan meedoen.
- **Punten:** 1 punt per geraden begrip, met optioneel de dobbelsteen (0, 1 of 2 eraf). Die rolt geanimeerd na afloop; tot dan is de uitkomst geheim. De uitlegger (of host) bevestigt. Het eerste team op de doelscore (15–50) wint.
- **Instellingen:** aantal teams, doelscore, tijd per beurt (30/45/60 s), kaarten, dobbelsteen en meekijken.

## Kaarten aanpassen

De begrippen staan in gewone tekstbestanden in [`kaarten/`](kaarten/):

- [`standaard.txt`](kaarten/standaard.txt): personen, plaatsen, dingen, film/tv/muziek, sport & spel, eten & drinken, diversen.
- [`kinderen.txt`](kaarten/kinderen.txt): dieren, eten & snoep, speelgoed, figuren uit boeken/tv/films, thuis & school, natuur, voertuigen & beroepen, sprookjes, feest.

Formaat: een regel `# Categorie: Naam` begint een categorie, daaronder één begrip per regel. Andere regels die met `#` beginnen zijn commentaar. Dubbele begrippen worden automatisch overgeslagen. Een kaart bevat 5 begrippen, zoveel mogelijk uit verschillende categorieën, en binnen een kamer komt een begrip pas terug als de stapel op is. Na het aanpassen herstart je de server (lokaal gaat dat met `start.bat` vanzelf).

## Tests

```powershell
node --test 30-seconds/test/thirty.test.js
```
