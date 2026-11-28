# Offline cache dla rozszerzenia Nextcloud Passwords (fork, MV3)

Data: 2026-11-28
Status: design zatwierdzony, przed planem implementacji
Baza: `v3/master` (Manifest V3 dla Chrome, MV2 dla Firefoksa), `passwords-client@1.0.0-alpha.6095`

## Problem

Rozszerzenie Nextcloud Passwords nie ma żadnego lokalnego cache'u. Każde odblokowanie i każde
wyszukanie hasła jest zapytaniem do serwera Nextcloud. Bez sieci użytkownik nie widzi żadnych
danych — vault jest pusty. Dotyczy to zarówno wersji MV2 (`master`), jak i MV3 (`v3/*`):
`src/js/Services/DatabaseService.js` używa IndexedDB wyłącznie do statystyk użycia haseł.

Upstream zna problem: issue #162 „Offline mode/Caching” (otwarte od 2021), #306 i #316
zamknięte jako duplikaty. Brak implementacji i brak planu.

## Cele

1. Przeglądanie, wyszukiwanie, autofill i kopiowanie haseł bez dostępu do serwera.
2. Tworzenie, edycja i kasowanie wpisów offline, z synchronizacją po powrocie sieci.
3. Konflikty zgłaszane użytkownikowi, nigdy cicho nadpisywane.
4. Zero zmian w `passwords-client` (paczek npm nie forkujemy).
5. Ochrona sekretów w spoczynku: ciphertext w IndexedDB, materiał odblokowania tylko w pamięci.

Poza zakresem: współdzielone wpisy (`share.*`) offline, TOTP po stronie serwera, wersja
Firefox-specific (kod wspólny, ale testujemy w Chromium).

## Ustalenia architektoniczne

### Punkt zaczepienia: klasa `network.api-request`

`src/js/Repositories/ApiRepository.js` (`_loadApis()`) tworzy klienta:

```js
let classes = new EnhancedClassLoader({'model.server': Server, 'logger': ErrorManager});
this._api[server.getId()] = new PasswordsClient(server, config, classes);
```

`BasicPasswordsClient.getRequest(path, type = 'request')` rozwiązuje klasę przez loader
(`getClass('network.request', ...)` — właśnie ta nazwa, `network.api-request` nie istnieje).
Dodajemy wpis nadpisujący:

```js
'network.request': (...args) => OfflineApiRequest.wrap(baseRequest(...args))
```

Uwaga: paczka nie eksportuje `./src/*` w `exports`, więc nie da się zaimportować `ApiRequest`.
Konstruktor bazowy bierzemy z `super._getDefaultClasses()['network.request']`.

`OfflineApiRequest.wrap()` (w naszym kodzie) dostaje gotową instancję `ApiRequest` i nadpisuje
`_executeRequest(url, options)`:

- **online**: `response = await super._executeRequest(url, options)`; zapis `response.clone()` do
  cache; zwrot oryginału bez zmian.
- **offline odczyt**: syntetyczna odpowiedź `new Response(JSON.stringify(cached), {status: 200,
  headers: {'content-type': 'application/json'}})`. Prawdziwy `Response` sprawia, że
  `ApiRequest.send()`, `_processJsonResponse()`, `_updateSessionId()` i warstwa modeli działają
  bez modyfikacji.
- **offline zapis**: wpis do kolejki mutacji + syntetyczna odpowiedź sukcesu (patrz „Zapisy offline”).

Ścieżkę logiczną (`1.0/password/list`) śledzimy nadpisując `setPath()` — `ApiRequest` nie ma gettera,
jest tylko pole `_path`.

Konsekwencja: `passwords-client` zostaje nietknięty, `npm update` go nie kasuje. Warunkiem jest
utrzymanie nazwy klasy `network.api-request`; przy zmianie upstreamu podmiana to jedna linia.

### Komponenty

| Plik | Rola | Zależy od |
|---|---|---|
| `src/js/Offline/OfflineApiRequest.js` | podklasa `ApiRequest`: routing online/offline, cache read-through, kolejka zapisów | VaultCache, MutationQueue, OfflineService |
| `src/js/Offline/VaultCache.js` | IndexedDB: ciphertext wpisów/folderów/tagów, keychain, meta | `src/js/Database/Database.js` |
| `src/js/Offline/MutationQueue.js` | kolejka zapisów, replay, `idMap`, klasyfikacja błędów | VaultCache, klient |
| `src/js/Offline/ConflictResolver.js` | trzy polityki rozstrzygania konfliktów | MutationQueue |
| `src/js/Offline/OfflineSession.js` | odblokowanie bez serwera: keychain z cache + klucze z `storage.session` | Encryption, OfflineService |
| `src/js/Services/OfflineService.js` | jedyne źródło prawdy o stanie online/offline, eventy `offline:enter/leave`, TTL | StorageService |
| `src/vue/App/**` | banner offline, licznik kolejki, lista konfliktów, „sync now” | popup, options |

Podział odpowiedzialności: `OfflineApiRequest` tylko trasuje, `VaultCache` tylko czyta/pisze do
IndexedDB, `MutationQueue` nie wie nic o UI. Stan „offline” ustala wyłącznie `OfflineService` —
reszta dostaje go jako wejście.

## Model danych

Osobna baza IndexedDB `passwords-offline`, **nie** mieszamy ze `statistics` (akcja „wyczyść
statystyki” w opcjach robi `deleteDatabase` i wywaliłaby sejf). Klucze zawierają `serverId` —
multi-server działa bez dodatkowej pracy.

| Store | Klucz | Zawartość |
|---|---|---|
| `passwords` | `[serverId, id]` | `ciphertextJson`, `revision`, `edited`, `localState`, `cachedAt` |
| `folders` | `[serverId, id]` | jak wyżej |
| `tags` | `[serverId, id]` | jak wyżej |
| `meta` | `serverId` | `keychainCSEv1r1` (zaszyfrowany), `lastSync`, `cseMode`, `apiVersion`, `idMap` |
| `mutations` | autoIncrement | `serverId`, `path`, `method`, `body`, `createdAt`, `attempts`, `state`, `itemKey` |
| `conflicts` | `[serverId, itemType, itemId]` | `local`, `remote`, `detectedAt` |

`localState`: `synced` | `pending` (ma wpis w `mutations`) | `conflict`. UI czyta wyłącznie to pole —
lista wpisów nie zna logiki kolejki.

Materiał odblokowania (S2) **nie** trafia do IndexedDB: trzymamy go w `chrome.storage.session`
(tylko pamięć, przeżywa śmierć service workera, ginie przy restarcie przeglądarki) pod kluczem
`offline.unlock.<serverId>` z polem `expires`.

## Zapisy offline

`Repositories/AbstractRepository.js` (`passwords-client`) narzuca sekwencję: `create()` **rzuca
wyjątek, jeśli model ma id**, wysyła `1.0/<typ>/create`, ustawia `id` i `revision` z odpowiedzi
serwera, a następnie wywołuje `findById()`. Offline musi to odwzorować:

1. `OfflineApiRequest` generuje UUID (`crypto.randomUUID()`), zapisuje rekord w cache z
   `localState: 'pending'`, zwraca `{id, revision}`.
2. Następujące `findById()` czyta z cache — model buduje się normalnie i odszyfrowuje kluczami z S2.

Ponieważ serwer nada własne `id` przy replay, `MutationQueue` prowadzi `idMap` (temp → real)
i przepisuje nim ciała oczekujących mutacji oraz referencje typu `password.folder`.

## Konflikty

Detekcja tam, gdzie serwer ją zgłasza:

- `delete`/`restore` niosą jawnie `{id, revision}` — stara rewizja kończy się odrzuceniem.
- `update` (PATCH) — `revision` jedzie w payloadzie tylko jeśli property jest `writeable` w definicji
  modelu; do weryfikacji w implementacji. Fallback: porównanie `edited` i `revision` z cache
  z aktualnym stanem serwera (`show`).

Polityka: brak automatycznego nadpisywania. Konflikt ustawia `localState: 'conflict'`, pokazuje
badge i trzy akcje:

- *zostaw lokalne* — retry na świeżej rewizji,
- *zostaw serwerowe* — usuń mutację i lokalną wersję,
- *duplikuj* — nowy wpis z lokalnej treści, wersja serwerowa zostaje nietknięta.

Replay: wyzwalacze = powrót sieci (event + udany probe), udane `session.open`, ręczne „sync now”.
Klasyfikacja błędów: sieć i 5xx → backoff i retry; 4xx poza konfliktem rewizji → dead-letter
z toastem, kolejka nie staje na jednym zatrutym wpisie.

## Bezpieczeństwo i cykl życia

- IndexedDB: wyłącznie ciphertext (E2E, libsodium) i zaszyfrowany keychain `CSEv1r1` — ten sam
  poziom zaufania co serwer.
- S2: klucze E2E w `chrome.storage.session`, TTL domyślnie spięty z timeoutem blokady serwera
  (`ServerTimeoutManager`), konfigurowalne.
- Po TTL `OfflineSession` wymaga hasła Nextcloud. Działa offline: Argon2 liczone lokalnie na
  `keychainCSEv1r1`, serwer nie jest potrzebny.
- Czyszczenie cache przy: zmianie hasła lub keychainu, usunięciu serwera, „zapomnij urządzenie”,
  ręcznym „wyczyść cache” w opcjach. Keychain i materiał odblokowania zawsze razem.
- TTL odczytu 7 dni: po nim dane nadal dostępne offline, oznaczone jako stare. Nie kasujemy ich —
  puste ręce offline są gorsze niż stary cache.

## Obsługa błędów

Trzy rozróżnialne stany:

| Stan | Detekcja | Zachowanie |
|---|---|---|
| offline | błąd sieci lub `navigator.onLine === false` | tryb offline, cache + kolejka |
| serwer padł | 5xx, timeout | tryb offline, cache + kolejka |
| brak autoryzacji | 401 | **nigdy** offline, wylogowanie i czyszczenie sesji |

`_executeRequest()` nie ma dziś timeoutu — request wisi. Dodajemy `AbortController` z limitem
(10 s), inaczej „offline” wykrywane jest po minutach.

## Ryzyka

| Ryzyko | Wpływ | Mitygacja |
|---|---|---|
| Upstream zmieni nazwę klasy `network.api-request` lub sygnaturę `_executeRequest` | warstwa offline przestaje się podpinać | jeden punkt podmiany w `ApiRepository`; test wykrywający brak podpięcia przy starcie |
| `revision` nie jest wysyłane w PATCH `update` | konflikt wykrywany dopiero po fakcie | fallback: porównanie `edited` + `revision` z `show` przed replayem |
| `chrome.storage.session` niedostępny (stary Chromium, Firefox) | brak S2 | degradacja do S1: hasło przy każdym odblokowaniu offline, bez utraty funkcji |
| Service worker ubity w trakcie zapisu do IndexedDB | częściowy zapis | wszystkie operacje cache w jednej transakcji per rekord |

## Testy

- Unit: `VaultCache` (CRUD, TTL, czyszczenie per serwer), `MutationQueue` (replay, `idMap`, backoff,
  dead-letter), `ConflictResolver` (trzy polityki), `OfflineApiRequest` (routing po path/metodzie).
- Wszystko na mocku `Response` — bez sieci i bez serwera Nextcloud.
- Integracyjnie: podmiana `_executeRequest` na atrapę symulującą tryby.
- Manualny smoke: DevTools → Network → Offline.

## Kryteria akceptacji v1

1. Offline: lista, wyszukiwanie, autofill i kopiowanie haseł działają z cache.
2. Offline: tworzenie, edycja i kasowanie wpisów oraz folderów działa i trafia do kolejki.
3. Po powrocie sieci kolejka ląduje na serwerze w całości.
4. Konflikt pokazuje się użytkownikowi zamiast cicho nadpisać dane.
5. Restart przeglądarki czyści materiał odblokowania; po TTL wymagane jest hasło.
6. `passwords-client` pozostaje niezmieniony (weryfikacja: brak vendorowanego kodu paczki w diffie).
