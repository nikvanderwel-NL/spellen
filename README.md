# Spellen

Lichtgewicht, Nederlandstalige webapps voor spelavonden. Iedereen speelt mee op zijn eigen telefoon. Alle spellen draaien samen op één kleine Node.js-server, zonder database en zonder `npm install`.

| Pad | Spel | Map |
| --- | --- | --- |
| `/` | Spelkeuze | [`public/`](public/) |
| `/fake-artist` (kamerlinks: `/12345`) | Fake Artist – tekenspel zonder vaste spelleider | [`fake-artist/`](fake-artist/) |
| `/30-seconds` (kamerlinks: `/30-seconds/12345`) | 30 Seconds – begrippen uitleggen in teams, met kinderkaarten | [`30-seconds/`](30-seconds/) |

Live: https://fake-artist-gfunwkhmla-ez.a.run.app

## Lokaal starten

Je hebt alleen **Node.js** nodig. Dubbelklik op **`start.bat`** in deze map, of typ in cmd/PowerShell:

```powershell
cd "C:\Git - Repo\spellen"
node --env-file-if-exists=.env --watch server.js
```

Open daarna `http://localhost:3000`. Met telefoons op hetzelfde wifi gebruik je het adres dat in het venster staat (bijv. `http://192.168.1.xx:3000`) of scan je de QR-code in de wachtkamer van een spel.

**Feedback beheren:** tik op het startscherm van 30 Seconds op *Feedback beheren* en vul het wachtwoord in, of open `/feedback`. Je ziet daar de feedback van beide spellen, kunt berichten kopiëren en afvinken als ze verwerkt zijn. Op deze pc zelf (`localhost`) is geen wachtwoord nodig. Het wachtwoord staat nooit in git: zet het lokaal in een bestand `.env` in deze map (`FEEDBACK_PASSWORD=...`; `.env` staat in `.gitignore`) en online als geheim in Cloud Run (zie hieronder).

Andere poort: `$env:PORT=4000; node server.js`.

## Tests

```powershell
node --test fake-artist/test/app.test.js 30-seconds/test/thirty.test.js test/host.test.js
```

## Opbouw

```
server.js        hoofdserver: verdeelt verzoeken over de spellen
public/          spelkeuzepagina (/)
shared/          gedeelde code: http-helpers, WebSocket, QR-codes
fake-artist/     Fake Artist (server, spelengine, woordenlijst, frontend, tests)
30-seconds/      30 Seconds (server, spelengine, kaarten, frontend, tests)
Dockerfile       één container met alle spellen voor Cloud Run
```

Een nieuw spel toevoegen: maak een map naast de andere, laat die een `handleRequest`/`handleUpgrade` onder een eigen pad (bijv. `/mijn-spel`) aanbieden, koppel hem in `server.js`, voeg hem toe aan `public/index.html` en aan de `COPY`-regels in de `Dockerfile`.

## Online zetten op Google Cloud Run

Alles draait als één container op [Cloud Run](https://cloud.google.com/run) (service `fake-artist`, project `fake-artist-nw`, regio `europe-west4`). De servicenaam is historisch; hij serveert inmiddels alle spellen.

**Belangrijke instellingen (en waarom):**
- `--max-instances=1`: kamers staan in het geheugen van de server; met meerdere kopieën zien spelers elkaars kamer niet.
- `--concurrency=1000`: elke open WebSocket telt als een verzoek; de standaard (80) zou na 80 spelers blokkeren.
- `--timeout=3600`: WebSockets mogen tot 60 minuten open blijven (de apps maken daarna zelf opnieuw verbinding).
- `--session-affinity`: houdt een telefoon zoveel mogelijk bij dezelfde instantie.
- Cloud Storage-bucket op `/data`: daar komt `feedback.json`, zodat feedback bewaard blijft. Kamers staan bewust in `/tmp` (tijdelijk geheugen).

### Eenmalig instellen

Installeer de [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) en voer uit in PowerShell (pas `PROJECT_ID` en de bucketnaam aan):

```powershell
gcloud auth login
gcloud config set project PROJECT_ID
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com

# Bucket voor feedback (in Nederland)
gcloud storage buckets create gs://PROJECT_ID-fake-artist-data --location=europe-west4 --uniform-bucket-level-access

# Beheerderssleutel voor feedbackbeheer als geheim (kies een lange, willekeurige waarde)
$key = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 40 | ForEach-Object { [char]$_ })
$key | gcloud secrets create fake-artist-admin-key --data-file=-
Write-Host "Bewaar deze sleutel veilig: $key"

# Wachtwoord voor feedbackbeheer in de browser (vul je eigen wachtwoord in)
Read-Host "Wachtwoord voor feedbackbeheer" | gcloud secrets create feedback-password --data-file=-
```

Geef het standaard-serviceaccount van Cloud Run toegang tot de bucket en het geheim (zie de projectnummer met `gcloud projects describe PROJECT_ID --format="value(projectNumber)"`):

```powershell
$sa = "PROJECTNUMMER-compute@developer.gserviceaccount.com"
gcloud storage buckets add-iam-policy-binding gs://PROJECT_ID-fake-artist-data --member="serviceAccount:$sa" --role="roles/storage.objectAdmin"
gcloud secrets add-iam-policy-binding fake-artist-admin-key --member="serviceAccount:$sa" --role="roles/secretmanager.secretAccessor"
gcloud secrets add-iam-policy-binding feedback-password --member="serviceAccount:$sa" --role="roles/secretmanager.secretAccessor"
```

### Uitrollen

Vanuit de root van deze repository. De eerste keer met alle instellingen:

```powershell
gcloud run deploy fake-artist `
  --source . `
  --region europe-west4 `
  --allow-unauthenticated `
  --execution-environment gen2 `
  --max-instances 1 --min-instances 0 `
  --concurrency 1000 --timeout 3600 --session-affinity `
  --cpu 1 --memory 512Mi `
  --add-volume name=data,type=cloud-storage,bucket=PROJECT_ID-fake-artist-data `
  --add-volume-mount volume=data,mount-path=/data `
  --set-secrets ADMIN_KEY=fake-artist-admin-key:latest,FEEDBACK_PASSWORD=feedback-password:latest
```

Daarna blijven die instellingen bewaard. Een nieuwe versie eerst veilig testen zonder dat spelers er last van hebben:

```powershell
gcloud run deploy fake-artist --source . --region europe-west4 --no-traffic --tag test
# test op de getoonde https://test---fake-artist-….run.app en zet hem daarna live:
gcloud run services update-traffic fake-artist --region europe-west4 --to-latest
```

Terug naar een vorige versie: `gcloud run revisions list --service fake-artist --region europe-west4` en dan `gcloud run services update-traffic fake-artist --region europe-west4 --to-revisions=<revisie>=100`.

**Automatisch uitrollen bij elke push** (nu niet ingesteld): koppel in de Cloud Console bij de service via *Continuous deployment / Connect repo* deze GitHub-repository (branch `main`, build type *Dockerfile*, Dockerfile-locatie `/Dockerfile`).

**Kosten:** met `--min-instances 0` schaalt de service naar nul als niemand speelt; voor een paar spelavonden per maand blijf je doorgaans binnen het gratis tegoed van Cloud Run. Na een stille periode duurt het eerste openen een paar seconden (koude start).

## Beveiliging

- **Feedbackbeheer:** de feedback-API vraagt de header `X-Admin-Key` met het wachtwoord (`FEEDBACK_PASSWORD`) of de lange `ADMIN_KEY` (vergeleken in constante tijd). De pagina `/feedback` zelf bevat geen gegevens en vraagt om het wachtwoord; de browser bewaart het alleen in `sessionStorage` van dat tabblad. Na 20 foute pogingen per 10 minuten wordt een IP tijdelijk geweigerd. Lokaal op je eigen pc werkt beheer zonder wachtwoord; op Cloud Run is dat uitgeschakeld.
- **Rate limits per IP** (per spel): op kamers aanmaken, deelnemen, mislukte kamercodes (tegen raden), feedback en QR-codes. Spelers op hetzelfde wifi delen één publiek IP; de limieten zijn daarop ruim gekozen.
- **Security-headers:** strikte Content-Security-Policy (geen inline scripts), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer` (kamercodes lekken niet via links) en HSTS achter HTTPS.
- **Limieten:** 20 spelers per kamer, 64 KB per verzoek en 5000 feedbackberichten.
- **CSV-export:** spelersinvoer die met `=`, `+`, `-` of `@` begint wordt onschadelijk gemaakt voor Excel.
- **Geen persoonsgegevens in git:** mappen met de naam `data/` staan in `.gitignore`.
- **Anti-cheat:** bij Fake Artist ontvangt de Fake Artist het geheime woord nooit; bij 30 Seconds krijgen de teamgenoten van de uitlegger de kaart pas na afloop van de beurt.

Instelbare omgevingsvariabelen: `PORT`, `DATA_DIR`, `ROOMS_SNAPSHOT_PATH` (Fake Artist), `THIRTY_ROOMS_SNAPSHOT_PATH` (30 Seconds), `ADMIN_KEY`, `FEEDBACK_PASSWORD` (wachtwoord voor feedbackbeheer), `TRUST_PROXY` (`true` achter een eigen proxy) en `ALLOW_LOCAL_ADMIN` (`false` om lokaal beheer zonder sleutel uit te zetten).
