# Offline Cache z kolejką zapisów — plan implementacji

> **For agentic workers:** REQUIRED SUB-SKILL: Use spark:subagent-driven-development (recommended) or spark:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rozszerzenie Nextcloud Passwords (fork, MV3) działa offline: czyta hasła z lokalnego cache i kolejkuje zapisy, które wracają na serwer po odzyskaniu sieci, z jawnym rozstrzyganiem konfliktów.

**Architecture:** Podmieniamy klasę `network.request` w `EnhancedClassLoader` na instancję `ApiRequest`, której `_executeRequest()` jest opakowane: online → oryginalny `fetch` + zapis ciphertextu do IndexedDB, offline → syntetyczny `Response` z cache (odczyt) lub wpis do kolejki mutacji (zapis). Warstwa `passwords-client` pozostaje nietknięta.

**Tech Stack:** JavaScript ESM, webpack 5, Vue 2 (popup/options), `passwords-client@1.0.0-alpha.6095`, IndexedDB, `chrome.storage.session`, Vitest + fake-indexeddb (nowe, tylko dev).

## Global Constraints

- `passwords-client` **nie może** być modyfikowany ani vendorowany; weryfikacja: brak katalogu paczki w diffie.
- Brak nowych zależności runtime. Nowe devDependencies: tylko `vitest`, `fake-indexeddb`.
- Kod produkcyjny w `src/js/Offline/`, `src/js/Services/`, `src/vue/Components/`. Testy w `tests/`.
- Aliasy importów: `@js` → `src/js`, `@vue` → `src/vue`, `@` → `src` (jak w `webpack.config.js`).
- Nazwa klasy w loaderze: `network.request`. Nazwy endpointów: `1.0/{password|folder|tag}/{list|find|show|create|update|delete|restore}`.
- Cache TTL odczytu: 7 dni (`604800000` ms). Timeout requestu: `10000` ms.
- Wszystkie operacje IndexedDB jednym rekordem = jedna transakcja.
- Komentarze i komunikaty UI po angielsku (konwencja repo); dokumentacja po polsku.

---

### Task 1: Harness testowy (Vitest + fake-indexeddb)

**Files:**
- Create: `vitest.config.mjs`, `tests/setup.js`, `tests/harness.test.js`
- Modify: `package.json`

**Interfaces:**
- Consumes: nic.
- Produces: `npm test` uruchamiający Vitest z aliasami `@js`/`@`/`@vue` i `indexedDB` z `fake-indexeddb`.

- [ ] **Step 1: Zainstaluj narzędzia**

```bash
cd ~/code/passwords-webextension
npm i -D vitest fake-indexeddb
```

- [ ] **Step 2: Dodaj skrypt testowy**

W `package.json`, w `"scripts"`, po `"ajv:compile"` dodaj przecinek i linię:

```json
"test": "vitest run",
"test:watch": "vitest"
```

- [ ] **Step 3: Napisz failing test**

`tests/harness.test.js`:

```js
import {describe, it, expect} from 'vitest';
import UuidHelper from '@js/Helper/UuidHelper';

describe('test harness', () => {
    it('resolves @js alias', () => {
        expect(UuidHelper.generate()).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('provides indexedDB', () => {
        expect(typeof indexedDB.open).toBe('function');
    });
});
```

- [ ] **Step 4: Uruchom — musi paść**

Run: `npx vitest run`
Expected: FAIL — `Failed to resolve import "@js/Helper/UuidHelper"`.

- [ ] **Step 5: Dodaj konfigurację**

`vitest.config.mjs`:

```js
import {defineConfig} from 'vitest/config';
import {fileURLToPath} from 'node:url';

const path = (p) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
    resolve: {
        alias: {
            '@js': path('./src/js'),
            '@vue': path('./src/vue'),
            '@': path('./src')
        }
    },
    test: {
        environment: 'node',
        include: ['tests/**/*.test.js'],
        setupFiles: ['tests/setup.js']
    }
});
```

`tests/setup.js`:

```js
import 'fake-indexeddb/auto';
```

- [ ] **Step 6: Uruchom — musi przejść**

Run: `npx vitest run`
Expected: PASS — 2 testy.

- [ ] **Step 7: Commit**

```bash
git add package.json package-lock.json vitest.config.mjs tests/
git commit -m "test: add vitest harness with aliases and fake-indexeddb"
```

---

### Task 2: `CacheStore` — cienka warstwa IndexedDB

**Files:**
- Create: `src/js/Offline/CacheStore.js`, `tests/offline/cache-store.test.js`

**Interfaces:**
- Consumes: nic (tylko `indexedDB` z globali).
- Produces: `new CacheStore(name = 'passwords-offline')` z metodami `open()`, `put(store, record)`, `get(store, key)`, `delete(store, key)`, `getAll(store)`, `getAllByServer(store, serverId)`, `deleteByServer(store, serverId)`, `clear(store)`, `close()`. Statyczna lista `CacheStore.STORES`.

- [ ] **Step 1: Napisz failing test**

`tests/offline/cache-store.test.js`:

```js
import {describe, it, expect, beforeEach} from 'vitest';
import CacheStore from '@js/Offline/CacheStore';

let store;

beforeEach(async () => {
    store = new CacheStore('test-cache');
    await store.open();
    for(let name of CacheStore.STORES) await store.clear(name);
});

describe('CacheStore', () => {
    it('roundtrips a record', async () => {
        await store.put('passwords', {key: 's1/p1', serverId: 's1', data: {id: 'p1'}});
        expect((await store.get('passwords', 's1/p1')).data.id).toBe('p1');
    });

    it('filters by server and deletes by server', async () => {
        await store.put('passwords', {key: 's1/p1', serverId: 's1'});
        await store.put('passwords', {key: 's2/p2', serverId: 's2'});

        expect((await store.getAllByServer('passwords', 's1')).length).toBe(1);

        await store.deleteByServer('passwords', 's1');
        expect((await store.getAll('passwords')).map((r) => r.key)).toEqual(['s2/p2']);
    });
});
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/cache-store.test.js`
Expected: FAIL — `Failed to resolve import "@js/Offline/CacheStore"`.

- [ ] **Step 3: Implementacja**

`src/js/Offline/CacheStore.js`:

```js
const DB_VERSION = 1;

export default class CacheStore {

    static get STORES() {
        return ['passwords', 'folders', 'tags', 'meta', 'mutations', 'conflicts'];
    }

    constructor(name = 'passwords-offline', factory = indexedDB) {
        this._name = name;
        this._factory = factory;
        this._db = null;
    }

    open() {
        if(this._db !== null) return Promise.resolve(this._db);

        return new Promise((resolve, reject) => {
            let request = this._factory.open(this._name, DB_VERSION);

            request.onupgradeneeded = () => {
                let db = request.result;
                for(let name of CacheStore.STORES) {
                    if(db.objectStoreNames.contains(name)) continue;
                    let objectStore = db.createObjectStore(name, {keyPath: 'key'});
                    if(name !== 'meta') objectStore.createIndex('serverId', 'serverId');
                }
            };
            request.onsuccess = () => {
                this._db = request.result;
                resolve(this._db);
            };
            request.onerror = () => reject(request.error);
        });
    }

    async put(store, record) {
        await this._run(store, 'readwrite', (objectStore) => objectStore.put(record));
        return record;
    }

    async get(store, key) {
        let result = await this._run(store, 'readonly', (objectStore) => objectStore.get(key));
        return result ?? null;
    }

    async delete(store, key) {
        await this._run(store, 'readwrite', (objectStore) => objectStore.delete(key));
    }

    async getAll(store) {
        let result = await this._run(store, 'readonly', (objectStore) => objectStore.getAll());
        return result ?? [];
    }

    async getAllByServer(store, serverId) {
        let result = await this._run(
            store,
            'readonly',
            (objectStore) => objectStore.index('serverId').getAll(serverId)
        );
        return result ?? [];
    }

    async deleteByServer(store, serverId) {
        let records = await this.getAllByServer(store, serverId);
        for(let record of records) await this.delete(store, record.key);
        return records.length;
    }

    async clear(store) {
        await this._run(store, 'readwrite', (objectStore) => objectStore.clear());
    }

    async close() {
        if(this._db === null) return;
        this._db.close();
        this._db = null;
    }

    async _run(store, mode, operation) {
        let db = await this.open();

        return new Promise((resolve, reject) => {
            let transaction = db.transaction([store], mode),
                request = operation(transaction.objectStore(store));

            request.onerror = () => reject(request.error);
            transaction.oncomplete = () => resolve(request ? request.result : undefined);
            transaction.onabort = () => reject(transaction.error ?? request?.error ?? new Error('Transaction aborted'));
        });
    }
}
```

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run tests/offline/cache-store.test.js`
Expected: PASS — 2 testy.

- [ ] **Step 5: Commit**

```bash
git add src/js/Offline/CacheStore.js tests/offline/cache-store.test.js
git commit -m "feat(offline): add IndexedDB cache store"
```

---

### Task 3: `VaultCache` — warstwa domenowa cache

**Files:**
- Create: `src/js/Offline/VaultCache.js`, `tests/offline/vault-cache.test.js`

**Interfaces:**
- Consumes: `CacheStore`.
- Produces: `new VaultCache(store, now = () => Date.now())` z metodami `putItems(type, serverId, items)`, `getItems(type, serverId)`, `getItem(type, serverId, id)`, `toApiData(record)`, `setLocalState(type, serverId, id, state)`, `setKeychain(serverId, text, meta = {})`, `getKeychain(serverId)`, `setIdMap(serverId, map)`, `getIdMap(serverId)`, `purgeServer(serverId)`, `isStale(record)`. Pole `VaultCache.READ_TTL = 604800000`. Typy: `'password' | 'folder' | 'tag'`, mapowane na store `passwords|folders|tags`.

- [ ] **Step 1: Napisz failing test**

`tests/offline/vault-cache.test.js`:

```js
import {describe, it, expect, beforeEach} from 'vitest';
import CacheStore from '@js/Offline/CacheStore';
import VaultCache from '@js/Offline/VaultCache';

let cache, clock;

beforeEach(async () => {
    let store = new CacheStore('test-vault');
    await store.open();
    for(let name of CacheStore.STORES) await store.clear(name);

    clock = 1000;
    cache = new VaultCache(store, () => clock);
});

describe('VaultCache', () => {
    it('stores and reads items per server', async () => {
        await cache.putItems('password', 's1', [{id: 'p1', label: 'a'}, {id: 'p2', label: 'b'}]);
        await cache.putItems('password', 's2', [{id: 'p3', label: 'c'}]);

        expect((await cache.getItems('password', 's1')).map((i) => i.id)).toEqual(['p1', 'p2']);
        expect((await cache.getItem('password', 's1', 'p2')).label).toBe('b');
    });

    it('hides cache metadata from api data', async () => {
        await cache.putItems('password', 's1', [{id: 'p1', label: 'a'}]);
        let record = await cache.getRecord('password', 's1', 'p1');
        let data = cache.toApiData(record);

        expect(data.label).toBe('a');
        expect(data.localState).toBeUndefined();
        expect(data.cachedAt).toBeUndefined();
        expect(data.key).toBeUndefined();
    });

    it('marks stale entries after 7 days', async () => {
        await cache.putItems('password', 's1', [{id: 'p1'}]);
        let record = await cache.getRecord('password', 's1', 'p1');

        expect(cache.isStale(record)).toBe(false);
        clock += VaultCache.READ_TTL + 1;
        expect(cache.isStale(record)).toBe(true);
    });

    it('purges one server without touching others', async () => {
        await cache.putItems('password', 's1', [{id: 'p1'}]);
        await cache.putItems('password', 's2', [{id: 'p2'}]);
        await cache.setKeychain('s1', 'ciphertext');

        await cache.purgeServer('s1');

        expect((await cache.getItems('password', 's1')).length).toBe(0);
        expect((await cache.getItems('password', 's2')).length).toBe(1);
        expect(await cache.getKeychain('s1')).toBe(null);
    });

    it('stores id map and keychain', async () => {
        await cache.setKeychain('s1', 'abc', {cseMode: 'CSEv1r1'});
        await cache.setIdMap('s1', {temp: 'real'});

        expect(await cache.getKeychain('s1')).toBe('abc');
        expect(await cache.getIdMap('s1')).toEqual({temp: 'real'});
    });
});
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/vault-cache.test.js`
Expected: FAIL — `Failed to resolve import "@js/Offline/VaultCache"`.

- [ ] **Step 3: Implementacja**

`src/js/Offline/VaultCache.js`:

```js
const STORE_BY_TYPE = {
    password: 'passwords',
    folder  : 'folders',
    tag     : 'tags'
};

const META_FIELDS = ['key', 'serverId', 'localState', 'cachedAt'];

export default class VaultCache {

    static get READ_TTL() {
        return 604800000;
    }

    constructor(store, now = () => Date.now()) {
        this._store = store;
        this._now = now;
    }

    async putItems(type, serverId, items, localState = 'synced') {
        let now = this._now();

        for(let item of items) {
            if(!item || !item.id) continue;

            let existing = await this.getRecord(type, serverId, item.id),
                state = localState;

            if(localState === 'synced' && (existing?.localState === 'pending' || existing?.localState === 'conflict')) {
                state = existing.localState;
            }

            await this._store.put(
                STORE_BY_TYPE[type],
                {
                    key       : `${serverId}/${item.id}`,
                    serverId,
                    localState: state,
                    cachedAt  : now,
                    revision  : item.revision ?? null,
                    edited    : item.edited ?? null,
                    data      : item
                }
            );
        }

        // Nothing is touched here: only a full list marks the server as synced (see `touch()`).
    }

    async getItems(type, serverId) {
        let records = await this._store.getAllByServer(STORE_BY_TYPE[type], serverId);

        return records
            .filter((record) => !record.data.trashed || record.localState !== 'synced')
            .map((record) => this.toApiData(record));
    }

    async getItem(type, serverId, id) {
        let record = await this._store.get(STORE_BY_TYPE[type], `${serverId}/${id}`);

        return record === null ? null : this.toApiData(record);
    }

    async getRecord(type, serverId, id) {
        return await this._store.get(STORE_BY_TYPE[type], `${serverId}/${id}`);
    }

    toApiData(record) {
        let data = {...record.data};
        for(let field of META_FIELDS) delete data[field];

        return data;
    }

    async setLocalState(type, serverId, id, state) {
        let record = await this.getRecord(type, serverId, id);
        if(record === null) return null;

        record.localState = state;
        await this._store.put(STORE_BY_TYPE[type], record);

        return record;
    }

    isStale(record) {
        if(!record?.cachedAt) return false;

        return this._now() - record.cachedAt > VaultCache.READ_TTL;
    }

    async hasSync(serverId) {
        let record = await this._store.get('meta', serverId);

        return record?.lastSync != null;
    }

    async prune(type, serverId, ids) {
        let store = STORE_BY_TYPE[type],
            keep = new Set(ids),
            records = await this._store.getAllByServer(store, serverId),
            removed = 0;

        for(let record of records) {
            if(keep.has(record.data?.id)) continue;
            if(record.localState !== 'synced') continue;

            await this._store.delete(store, record.key);
            removed++;
        }

        return removed;
    }

    async setKeychain(serverId, text, meta = {}) {
        let record = (await this._store.get('meta', serverId)) ?? {key: serverId, serverId};

        record.keychainCSEv1r1 = text;
        record.updated = this._now();
        Object.assign(record, meta);

        await this._store.put('meta', record);
    }

    async getKeychain(serverId) {
        let record = await this._store.get('meta', serverId);

        return record?.keychainCSEv1r1 ?? null;
    }

    async setIdMap(serverId, map) {
        let record = (await this._store.get('meta', serverId)) ?? {key: serverId, serverId};

        record.idMap = map;
        await this._store.put('meta', record);
    }

    async getIdMap(serverId) {
        let record = await this._store.get('meta', serverId);

        return record?.idMap ?? {};
    }

    async touch(serverId) {
        let record = (await this._store.get('meta', serverId)) ?? {key: serverId, serverId};

        record.lastSync = this._now();
        await this._store.put('meta', record);
    }

    async purgeServer(serverId) {
        for(let type of Object.values(STORE_BY_TYPE)) await this._store.deleteByServer(type, serverId);
        for(let name of ['mutations', 'conflicts']) await this._store.deleteByServer(name, serverId);
        await this._store.delete('meta', serverId);
    }
}
```

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run tests/offline/vault-cache.test.js`
Expected: PASS — 5 testów.

- [ ] **Step 5: Commit**

```bash
git add src/js/Offline/VaultCache.js tests/offline/vault-cache.test.js
git commit -m "feat(offline): add vault cache domain layer"
```

---

### Task 4: `OfflineService` — stan online/offline i TTL odblokowania

**Files:**
- Create: `src/js/Offline/OfflineService.js`, `tests/offline/offline-service.test.js`

**Interfaces:**
- Consumes: `emit` z `@js/Event/Events` (wstrzykiwane w testach).
- Produces: `new OfflineService({storage, now, emitEvent})` z `get offline`, `enterOffline(reason)`, `leaveOffline()`, `setUnlock(serverId, keys, ttlMs)`, `getUnlock(serverId)`, `clearUnlock(serverId)`, `unlockTtl()`. Eventy: `offline:enter`, `offline:leave`. Eksport instancji domyślnej `default`.

- [ ] **Step 1: Napisz failing test**

`tests/offline/offline-service.test.js`:

```js
import {describe, it, expect, beforeEach} from 'vitest';
import OfflineService from '@js/Offline/OfflineService';

let service, events, clock, storage;

beforeEach(() => {
    clock = 1000;
    events = [];
    storage = new Map();

    service = new OfflineService({
        now      : () => clock,
        emitEvent: (name) => events.push(name),
        storage  : {
            get   : (key) => Promise.resolve(storage.get(key) ?? null),
            set   : (key, value) => { storage.set(key, value); return Promise.resolve(); },
            remove: (key) => { storage.delete(key); return Promise.resolve(); }
        }
    });
});

describe('OfflineService', () => {
    it('emits enter and leave once', async () => {
        service.enterOffline('network');
        service.enterOffline('network');
        expect(events).toEqual(['offline:enter']);
        expect(service.offline).toBe(true);

        service.leaveOffline();
        expect(events).toEqual(['offline:enter', 'offline:leave']);
        expect(service.offline).toBe(false);
    });

    it('keeps unlocked keys until ttl expires', async () => {
        await service.setUnlock('s1', ['aabb'], 60000);
        expect(await service.getUnlock('s1')).toEqual(['aabb']);

        clock += 60001;
        expect(await service.getUnlock('s1')).toBe(null);
    });

    it('clears unlock material', async () => {
        await service.setUnlock('s1', ['aabb'], 60000);
        await service.clearUnlock('s1');
        expect(await service.getUnlock('s1')).toBe(null);
    });
});
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/offline-service.test.js`
Expected: FAIL — `Failed to resolve import "@js/Offline/OfflineService"`.

- [ ] **Step 3: Implementacja**

`src/js/Offline/OfflineService.js`:

```js
import {emit} from '@js/Event/Events';

const UNLOCK_TTL = 3600000;
const UNLOCK_PREFIX = 'offline.unlock.';

class OfflineService {

    constructor({storage = null, now = () => Date.now(), emitEvent = emit} = {}) {
        this._storage = storage;
        this._now = now;
        this._emit = emitEvent;
        this._offline = false;
        this._reason = null;
        this._memory = new Map();
    }

    configure({storage = null, now = null, emitEvent = null} = {}) {
        if(storage !== null) this._storage = storage;
        if(now !== null) this._now = now;
        if(emitEvent !== null) this._emit = emitEvent;

        return this;
    }

    get offline() {
        return this._offline;
    }

    get reason() {
        return this._reason;
    }

    enterOffline(reason = 'unknown') {
        if(this._offline) return;

        this._offline = true;
        this._reason = reason;
        this._emit('offline:enter', {reason});
    }

    leaveOffline() {
        if(!this._offline) return;

        this._offline = false;
        this._reason = null;
        this._emit('offline:leave');
    }

    unlockTtl() {
        return UNLOCK_TTL;
    }

    async setUnlock(serverId, keys, ttlMs = UNLOCK_TTL) {
        await this._setItem(
            UNLOCK_PREFIX + serverId,
            {keys, expires: this._now() + ttlMs}
        );
    }

    async getUnlock(serverId) {
        let value = await this._getItem(UNLOCK_PREFIX + serverId);
        if(value === null) return null;

        if(value.expires <= this._now()) {
            await this.clearUnlock(serverId);
            return null;
        }

        return value.keys;
    }

    async clearUnlock(serverId) {
        await this._removeItem(UNLOCK_PREFIX + serverId);
    }

    async _getItem(key) {
        if(this._storage !== null) return await this._storage.get(key);
        return this._memory.get(key) ?? null;
    }

    async _setItem(key, value) {
        if(this._storage !== null) return await this._storage.set(key, value);
        this._memory.set(key, value);
    }

    async _removeItem(key) {
        if(this._storage !== null) return await this._storage.remove(key);
        this._memory.delete(key);
    }
}

export default new OfflineService();
export {OfflineService};
```

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run tests/offline/offline-service.test.js`
Expected: PASS — 3 testy.

- [ ] **Step 5: Commit**

```bash
git add src/js/Offline/OfflineService.js tests/offline/offline-service.test.js
git commit -m "feat(offline): add offline state and unlock TTL service"
```

---

### Task 5: `OfflineApiRequest` — klasyfikacja i odczyt z cache

**Files:**
- Create: `src/js/Offline/OfflineApiRequest.js`, `tests/offline/offline-api-request.test.js`

**Interfaces:**
- Consumes: `VaultCache`, `OfflineService`, `MutationQueue` (Task 7) — przyjmowane jako `deps`.
- Produces: `classify(path, method)` → `'read' | 'write' | 'ignored'`; `handle({serverId, path, method, body}, url, options, send, deps)` → `Promise<Response>`; `wrap(request, deps)` → ta sama instancja `ApiRequest` z nadpisanym `_executeRequest`. `deps = {cache, service, queue}`.

- [ ] **Step 1: Napisz failing test**

`tests/offline/offline-api-request.test.js`:

```js
import {describe, it, expect, beforeEach, vi} from 'vitest';
import {classify, handle} from '@js/Offline/OfflineApiRequest';

const ITEMS = [{id: 'p1', label: 'a', revision: 1}];

let deps, serverId, service, cache, queue;

beforeEach(() => {
    serverId = 's1';
    service = {offline: false, enterOffline: vi.fn(), leaveOffline: vi.fn()};
    cache = {
        items  : new Map(),
        putItems: vi.fn(async (type, sid, items) => { cache.items.set(`${sid}/${type}`, items); }),
        getItems: vi.fn(async (type, sid) => cache.items.get(`${sid}/${type}`) ?? []),
        getItem : vi.fn(async (type, sid, id) => (cache.items.get(`${sid}/${type}`) ?? []).find((i) => i.id === id) ?? null)
    };
    queue = {enqueue: vi.fn()};
    deps = {cache, service, queue};
});

describe('classify', () => {
    it('marks endpoints', () => {
        expect(classify('1.0/password/list')).toBe('read');
        expect(classify('1.0/password/show')).toBe('read');
        expect(classify('1.0/folder/update', 'PATCH')).toBe('write');
        expect(classify('1.0/password/create', 'POST')).toBe('write');
        expect(classify('1.0/service/password')).toBe('ignored');
    });
});

describe('handle online', () => {
    it('passes through and caches read responses', async () => {
        let send = vi.fn(async () => new Response(JSON.stringify(ITEMS), {
            status: 200, headers: {'content-type': 'application/json'}
        }));

        let response = await handle({serverId, path: '1.0/password/list'}, 'u', {}, send, deps);

        expect(await response.json()).toEqual(ITEMS);
        expect(cache.putItems).toHaveBeenCalledWith('password', serverId, ITEMS);
    });

    it('enters offline on network error and serves cache', async () => {
        cache.items.set('s1/password', ITEMS);
        await handle({serverId, path: '1.0/password/list'}, 'u', {}, async () => { throw new TypeError('Failed to fetch'); }, deps);

        expect(service.enterOffline).toHaveBeenCalledWith('network');

        service.offline = true;
        let response = await handle({serverId, path: '1.0/password/list'}, 'u', {}, vi.fn(), deps);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(ITEMS);
    });
});

describe('handle offline', () => {
    it('serves single item for show', async () => {
        service.offline = true;
        cache.items.set('s1/password', ITEMS);
        let send = vi.fn();

        let response = await handle({serverId, path: '1.0/password/show', body: {id: 'p1'}}, 'u', {}, send, deps);

        expect(await response.json()).toEqual(ITEMS[0]);
        expect(send).not.toHaveBeenCalled();
    });

    it('throws a 503 response when nothing is cached', async () => {
        service.offline = true;
        let response = await handle({serverId, path: '1.0/password/list'}, 'u', {}, vi.fn(), deps);

        expect(response.status).toBe(503);
    });

    it('delegates writes to the queue', async () => {
        service.offline = true;
        let response = await handle(
            {serverId, path: '1.0/password/create', method: 'POST', body: {label: 'x'}}, 'u', {}, vi.fn(), deps
        );

        expect(queue.enqueue).toHaveBeenCalled();
        expect(response.status).toBe(200);
    });
});
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/offline-api-request.test.js`
Expected: FAIL — `Failed to resolve import "@js/Offline/OfflineApiRequest"`.

- [ ] **Step 3: Implementacja**

`src/js/Offline/OfflineApiRequest.js`:

```js
const ITEM = '(?:password|folder|tag)';
const READ_RE = new RegExp(`^1\\.0/${ITEM}/(?:list|find|show)$`);
const WRITE_RE = new RegExp(`^1\\.0/${ITEM}/(?:create|update|delete|restore)$`);
const TYPE_RE = /^1\.0\/(password|folder|tag)\//;
const TIMEOUT = 10000;
const OPERATION_METHOD = {create: 'POST', update: 'PATCH', delete: 'DELETE', restore: 'PATCH'};

function methodFor(path, fallback) {
    let match = /\/(create|update|delete|restore)$/.exec(path);

    return match === null ? fallback : OPERATION_METHOD[match[1]];
}

function isJson(response) {
    let type = response.headers.get('content-type') ?? '';

    return response.ok && type.includes('application/json');
}

async function writeCache(meta, response, deps) {
    if(!isJson(response)) return;

    try {
        let data = await response.clone().json(),
            items = Array.isArray(data) ? data : [data];

        await deps.cache.putItems(typeOf(meta.path), meta.serverId, items);

        if(meta.path.endsWith('/list')) {
            await deps.cache.prune(typeOf(meta.path), meta.serverId, items.map((item) => item.id));
        }
    } catch(error) {
        console.warn('Offline cache write failed', error);
    }
}

function classify(path) {
    if(typeof path !== 'string') return 'ignored';
    if(READ_RE.test(path)) return 'read';
    if(WRITE_RE.test(path)) return 'write';

    return 'ignored';
}

function typeOf(path) {
    let match = TYPE_RE.exec(path);

    return match === null ? null : match[1];
}

function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {status, headers: {'content-type': 'application/json'}});
}

function isNetworkError(error) {
    return error instanceof TypeError || error?.name === 'AbortError';
}

async function withTimeout(send, url, options) {
    let controller = new AbortController(),
        timer = setTimeout(() => controller.abort(), TIMEOUT);

    try {
        return await send(url, {...options, signal: controller.signal});
    } finally {
        clearTimeout(timer);
    }
}

async function readCached(meta, deps) {
    let type = typeOf(meta.path);

    if(meta.path.endsWith('/show')) {
        return await deps.cache.getItem(type, meta.serverId, meta.body?.id);
    }

    return await deps.cache.getItems(type, meta.serverId);
}

async function handle(meta, url, options, send, deps) {
    let kind = classify(meta.path);

    if(kind === 'ignored') {
        let response = await withTimeout(send, url, options);

        if(deps.service.offline && typeof deps.service.leaveOffline === 'function') deps.service.leaveOffline();

        return response;
    }

    if(!deps.service.offline) {
        try {
            let response = await withTimeout(send, url, options);

            if(kind === 'read') await writeCache(meta, response, deps);

            return response;
        } catch(error) {
            if(!isNetworkError(error)) throw error;
            deps.service.enterOffline('network');
        }
    }

    if(kind === 'write') {
        let data = await deps.queue.enqueue({
            serverId: meta.serverId,
            path    : meta.path,
            method  : methodFor(meta.path, meta.method),
            body    : meta.body
        });

        return jsonResponse(data);
    }

    let cached = await readCached(meta, deps);

    if(cached === null) return jsonResponse({message: 'No cached data available offline'}, 503);

    // Pusta tablica znaczy "nigdy nie zsynchronizowano" tylko dla serwera bez zakończonej synchronizacji.
    if(Array.isArray(cached) && cached.length === 0 && !(await deps.cache.hasSync(meta.serverId))) {
        return jsonResponse({message: 'No cached data available offline'}, 503);
    }

    return jsonResponse(cached);
}

function wrap(request, deps) {
    let meta = {serverId: null, path: null, method: 'GET', body: null},
        setPath = request.setPath.bind(request),
        setMethod = request.setMethod.bind(request),
        setData = request.setData.bind(request),
        execute = request._executeRequest.bind(request);

    meta.serverId = request._api.getServer().getId();

    request.setPath = (path) => { meta.path = path; return setPath(path); };
    request.setMethod = (method) => { meta.method = method; return setMethod(method); };
    request.setData = (data) => { meta.body = data; return setData(data); };
    request._executeRequest = (url, options) => handle(meta, url, options, execute, deps);

    return request;
}

export {classify, handle, methodFor, wrap, typeOf};
export default {classify, handle, methodFor, wrap, typeOf};
```

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run tests/offline/offline-api-request.test.js`
Expected: PASS — 6 testów.

- [ ] **Step 5: Commit**

```bash
git add src/js/Offline/OfflineApiRequest.js tests/offline/offline-api-request.test.js
git commit -m "feat(offline): classify requests and serve cache offline"
```

---

### Task 6: Syntetyczne odpowiedzi dla zapisów offline

**Files:**
- Create: `src/js/Offline/OfflineWriteSynthesizer.js`, `tests/offline/offline-write-synthesizer.test.js`
- Modify: `src/js/Offline/OfflineApiRequest.js`

**Interfaces:**
- Consumes: `VaultCache`, `MutationQueue`, `crypto.randomUUID()`.
- Produces: `synthesize(meta, deps)` → `Promise<object>` zwracające ciało odpowiedzi serwera: `create` → `{id, revision: 1}`, `update|delete|restore` → `{revision: n}`. Zapisuje rekord w cache z `localState: 'pending'` i kolejkuje mutację.

- [ ] **Step 1: Napisz failing test**

`tests/offline/offline-write-synthesizer.test.js`:

```js
import {describe, it, expect, beforeEach, vi} from 'vitest';
import {synthesize} from '@js/Offline/OfflineWriteSynthesizer';

let deps, records, queue;

beforeEach(() => {
    records = new Map();
    queue = {enqueue: vi.fn(async (m) => ({id: m.body.id ?? 'generated', revision: 1}))};
    deps = {
        queue,
        cache: {
            putItems  : vi.fn(async (type, sid, items, state) => {
                for(let item of items) records.set(`${sid}/${type}/${item.id}`, {...item, localState: state});
            }),
            getRecord : vi.fn(async (type, sid, id) => records.get(`${sid}/${type}/${id}`) ?? null),
            setLocalState: vi.fn(async (type, sid, id, state) => { records.get(`${sid}/${type}/${id}`).localState = state; })
        }
    };
});

describe('synthesize create', () => {
    it('generates an id, caches the item and queues the mutation', async () => {
        let data = await synthesize(
            {serverId: 's1', path: '1.0/password/create', method: 'POST', body: {label: 'x', cseType: 'CSEv1r1'}},
            deps
        );

        expect(data.id).toMatch(/^[0-9a-f-]{36}$/);
        expect(data.revision).toBe(1);
        expect(records.get(`s1/password/${data.id}`).localState).toBe('pending');
        expect(queue.enqueue).toHaveBeenCalledWith(
            expect.objectContaining({
                serverId: 's1',
                path    : '1.0/password/create',
                method  : 'POST',
                body    : {label: 'x', cseType: 'CSEv1r1', id: data.id}
            })
        );
    });
});

describe('synthesize update', () => {
    it('bumps revision and keeps cached payload', async () => {
        records.set('s1/password/p1', {id: 'p1', label: 'old', revision: 2, localState: 'synced'});

        let data = await synthesize(
            {serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1', label: 'new', revision: 2}},
            deps
        );

        expect(data.revision).toBe(3);
        expect(records.get('s1/password/p1').label).toBe('new');
        expect(records.get('s1/password/p1').localState).toBe('pending');
    });
});

describe('synthesize delete', () => {
    it('marks item trashed and returns new revision', async () => {
        records.set('s1/folder/f1', {id: 'f1', revision: 1, localState: 'synced'});

        let data = await synthesize({serverId: 's1', path: '1.0/folder/delete', method: 'DELETE', body: {id: 'f1', revision: 1}}, deps);

        expect(data.revision).toBe(2);
        expect(records.get('s1/folder/f1').trashed).toBe(true);
    });
});
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/offline-write-synthesizer.test.js`
Expected: FAIL — `Failed to resolve import "@js/Offline/OfflineWriteSynthesizer"`.

- [ ] **Step 3: Implementacja**

`src/js/Offline/OfflineWriteSynthesizer.js`:

```js
import {methodFor} from '@js/Offline/OfflineApiRequest';

import {methodFor} from '@js/Offline/OfflineApiRequest';

const OPERATION_RE = /^1\.0\/(password|folder|tag)\/(create|update|delete|restore)$/;

function nextRevision(record, body) {
    return (record?.revision ?? record?.data?.revision ?? body?.revision ?? 0) + 1;
}

async function synthesize(meta, deps) {
    let match = OPERATION_RE.exec(meta.path),
        type = match[1],
        operation = match[2],
        body = {...(meta.body ?? {})};

    // toApiObject() keeps every configured model property, so write bodies carry keys whose value
    // is undefined. Copying those over the cached item would blank real ciphertext fields.
    for(let key in body) {
        if(body[key] === undefined) delete body[key];
    }

    if(operation === 'create') {
        let id = crypto.randomUUID(),
            item = {...body, id, revision: 1};

        // Queue first: a pending record without a queued mutation never replays and never leaves pending.
        await deps.queue.enqueue({serverId: meta.serverId, path: meta.path, method: methodFor(meta.path, meta.method), body: {...body, id}});
        await deps.cache.putItems(type, meta.serverId, [item], 'pending');

        return {id, revision: 1};
    }

    let record = await deps.cache.getRecord(type, meta.serverId, body.id),
        revision = nextRevision(record, body),
        item = {...(record?.data ?? {}), ...body, revision};

    if(record === null) console.warn('Offline write without cached record', meta.path, body.id);

    if(operation === 'delete') item.trashed = true;
    if(operation === 'restore') item.trashed = false;

    // The client's revision is authoritative: the cache can lag behind by one when a write response
    // was never cached, and delete/restore bodies carry the value used for optimistic locking.
    await deps.queue.enqueue({serverId: meta.serverId, path: meta.path, method: methodFor(meta.path, meta.method), body: {...body, revision: body.revision ?? record?.revision}});
    await deps.cache.putItems(type, meta.serverId, [item], 'pending');

    return {revision};
}

export {synthesize};
export default {synthesize};
```

W `src/js/Offline/OfflineApiRequest.js` podmień gałąź zapisu:

```js
import {synthesize} from '@js/Offline/OfflineWriteSynthesizer';

// w handle(), zamiast:
//   let data = await deps.queue.enqueue({...}); return jsonResponse(data);
    if(kind === 'write') {
        return jsonResponse(await synthesize(meta, deps));
    }
```

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run tests/offline/offline-write-synthesizer.test.js tests/offline/offline-api-request.test.js`
Expected: PASS — 9 testów.

- [ ] **Step 5: Commit**

```bash
git add src/js/Offline/OfflineWriteSynthesizer.js src/js/Offline/OfflineApiRequest.js tests/offline/
git commit -m "feat(offline): synthesize server responses for offline writes"
```

---

### Task 7: `MutationQueue` — kolejka, replay, idMap, klasyfikacja błędów

**Files:**
- Create: `src/js/Offline/MutationQueue.js`, `tests/offline/mutation-queue.test.js`

**Interfaces:**
- Consumes: `CacheStore` (store `mutations`), `VaultCache` (`setIdMap`, `getIdMap`, `setLocalState`), wstrzykiwana funkcja `send(path, method, body)`.
- Produces: `new MutationQueue({store, cache, send, now})` z `enqueue(mutation)` → `Promise<object>` (syntetyczna odpowiedź), `list(serverId)`, `pendingCount(serverId)`, `replay(serverId)` → `Promise<{sent, failed, conflicts}>`, `dropRecord(key)`.

- [ ] **Step 1: Napisz failing test**

`tests/offline/mutation-queue.test.js`:

```js
import {describe, it, expect, beforeEach, vi} from 'vitest';
import CacheStore from '@js/Offline/CacheStore';
import VaultCache from '@js/Offline/VaultCache';
import MutationQueue from '@js/Offline/MutationQueue';

let store, cache, send, queue, clock;

beforeEach(async () => {
    store = new CacheStore('test-mutations');
    await store.open();
    for(let name of CacheStore.STORES) await store.clear(name);

    clock = 1000;
    cache = new VaultCache(store, () => clock);
    send = vi.fn(async () => ({revision: 2}));
    queue = new MutationQueue({store, cache, send: (...args) => send(...args), now: () => clock});
});

describe('MutationQueue', () => {
    it('replays in insertion order and clears the queue', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/create', method: 'POST', body: {label: 'a'}});
        await queue.enqueue({serverId: 's1', path: '1.0/password/create', method: 'POST', body: {label: 'b'}});

        let result = await queue.replay('s1');

        expect(result.sent).toBe(2);
        expect(send.mock.calls.map((c) => c[2].label)).toEqual(['a', 'b']);
        expect(await queue.pendingCount('s1')).toBe(0);
    });

    it('stops on network error and keeps the record', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/create', method: 'POST', body: {label: 'a'}});
        send.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });

        let result = await queue.replay('s1');

        expect(result.failed).toBe(1);
        expect(await queue.pendingCount('s1')).toBe(1);
    });

    it('rewrites temp ids using the id map', async () => {
        await cache.setIdMap('s1', {temp: 'real'});
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'temp', label: 'a'}});

        await queue.replay('s1');

        expect(send.mock.calls[0][2].id).toBe('real');
    });

    it('records a conflict on revision mismatch and keeps local data', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1', revision: 1}});
        send.mockImplementation(async () => { throw {status: 409, message: 'Conflict'}; });

        let result = await queue.replay('s1');

        expect(result.conflicts).toBe(1);
        let conflicts = await store.getAllByServer('conflicts', 's1');
        expect(conflicts.length).toBe(1);
        expect(await queue.pendingCount('s1')).toBe(0);
    });
});
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/mutation-queue.test.js`
Expected: FAIL — `Failed to resolve import "@js/Offline/MutationQueue"`.

- [ ] **Step 3: Implementacja**

`src/js/Offline/MutationQueue.js`:

```js
const MAX_ATTEMPTS = 5;
const STATE_PENDING = 'pending';
const STATE_CONFLICT = 'conflict';
const STATE_DEAD = 'dead';

function typeOf(path) {
    let match = /^1\.0\/(password|folder|tag)\//.exec(path);

    return match === null ? null : match[1];
}

function isConflict(error) {
    return error?.status === 409 || error?.response?.status === 409;
}

function isNetworkError(error) {
    return error instanceof TypeError || error?.name === 'AbortError';
}

export default class MutationQueue {

    constructor({store, cache, send, now = () => Date.now()}) {
        this._store = store;
        this._cache = cache;
        this._send = send;
        this._now = now;
    }

    async enqueue({serverId, path, method, body}) {
        let record = {
            key      : crypto.randomUUID(),
            serverId,
            path,
            method,
            body,
            attempts : 0,
            state    : STATE_PENDING,
            createdAt: this._now()
        };

        await this._store.put('mutations', record);

        return {revision: body?.revision ?? 1, id: body?.id};
    }

    async list(serverId) {
        let records = await this._store.getAllByServer('mutations', serverId);

        return records.sort((a, b) => a.createdAt - b.createdAt);
    }

    async pendingCount(serverId) {
        let records = await this.list(serverId);

        return records.filter((record) => record.state !== STATE_DEAD).length;
    }

    async replay(serverId) {
        let records = await this.list(serverId),
            idMap = await this._cache.getIdMap(serverId),
            result = {sent: 0, failed: 0, conflicts: 0, dead: 0};

        for(let record of records) {
            let body = this._applyIdMap(record.body, idMap);

            try {
                let response = await this._send(record.serverId, record.path, record.method, body);
                await this._store.delete('mutations', record.key);
                result.sent++;

                await this._applyServerState(serverId, record, body, response, idMap);
            } catch(error) {
                if(isConflict(error)) {
                    await this._recordConflict(serverId, record, body);
                    await this._store.delete('mutations', record.key);
                    result.conflicts++;
                    continue;
                }

                // The send never reached the server, so the record is not at fault and must survive
                // unchanged: burning an attempt here would dead-letter a change the server never saw.
                if(isNetworkError(error)) {
                    result.failed++;
                    break;
                }

                record.attempts++;
                if(record.attempts >= MAX_ATTEMPTS) {
                    record.state = STATE_DEAD;
                    await this._store.put('mutations', record);
                    result.dead++;
                    continue;
                }

                await this._store.put('mutations', record);
                result.failed++;
            }
        }

        return result;
    }

    async dropRecord(key) {
        await this._store.delete('mutations', key);
    }

    _applyIdMap(body, idMap) {
        if(body === null || typeof body !== 'object') return body;

        let mapped = {...body};
        if(typeof mapped.id === 'string' && idMap[mapped.id]) mapped.id = idMap[mapped.id];
        if(typeof mapped.folder === 'string' && idMap[mapped.folder]) mapped.folder = idMap[mapped.folder];

        return mapped;
    }

    async _applyServerState(serverId, record, body, response, idMap) {
        let type = typeOf(record.path);
        if(type === null) return;

        if(record.path.endsWith('/create') && response?.id && body.id !== response.id) {
            idMap[body.id] = response.id;
            await this._cache.setIdMap(serverId, idMap);
        }

        let id = response?.id ?? body.id;
        if(typeof id === 'string') await this._cache.setLocalState(type, serverId, id, 'synced');
    }

    async _recordConflict(serverId, record, body) {
        let type = typeOf(record.path),
            id = body?.id ?? record.key;

        await this._store.put('conflicts', {
            key      : `${serverId}/${type}/${id}`,
            serverId,
            itemType : type,
            itemId   : id,
            local    : body,
            remote   : null,
            detectedAt: this._now()
        });

        if(type !== null && typeof body?.id === 'string') {
            await this._cache.setLocalState(type, serverId, body.id, STATE_CONFLICT);
        }
    }
}

export {MAX_ATTEMPTS, STATE_PENDING, STATE_CONFLICT, STATE_DEAD};
```

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run tests/offline/mutation-queue.test.js`
Expected: PASS — 4 testy.

- [ ] **Step 5: Commit**

```bash
git add src/js/Offline/MutationQueue.js tests/offline/mutation-queue.test.js
git commit -m "feat(offline): add mutation queue with replay and id map"
```

---

### Task 8: `ConflictResolver` — trzy polityki

**Files:**
- Create: `src/js/Offline/ConflictResolver.js`, `tests/offline/conflict-resolver.test.js`

**Interfaces:**
- Consumes: `MutationQueue`-store (`CacheStore`), `VaultCache`.
- Produces: `new ConflictResolver({store, cache})` z `list(serverId)`, `resolve(serverId, itemType, itemId, policy)` → `Promise<{resolved: boolean}>`. `policy`: `'keep-local' | 'keep-server' | 'duplicate'`.

- [ ] **Step 1: Napisz failing test**

`tests/offline/conflict-resolver.test.js`:

```js
import {describe, it, expect, beforeEach} from 'vitest';
import CacheStore from '@js/Offline/CacheStore';
import VaultCache from '@js/Offline/VaultCache';
import ConflictResolver from '@js/Offline/ConflictResolver';

let store, cache, resolver, remote;

beforeEach(async () => {
    store = new CacheStore('test-conflicts');
    await store.open();
    for(let name of CacheStore.STORES) await store.clear(name);

    cache = new VaultCache(store, () => 1000);
    remote = {getData: () => ({id: 'p1', label: 'server', revision: 5})};
    resolver = new ConflictResolver({store, cache, fetchRemote: async () => remote.getData()});

    await cache.putItems('password', 's1', [{id: 'p1', label: 'local', revision: 2}], 'conflict');
    await store.put('conflicts', {
        key: 's1/password/p1', serverId: 's1', itemType: 'password', itemId: 'p1',
        local: {id: 'p1', label: 'local', revision: 2}, remote: null, detectedAt: 1000
    });
});

describe('ConflictResolver', () => {
    it('lists pending conflicts', async () => {
        expect((await resolver.list('s1')).length).toBe(1);
    });

    it('keep-local queues a new mutation and clears the conflict', async () => {
        let result = await resolver.resolve('s1', 'password', 'p1', 'keep-local');

        expect(result.resolved).toBe(true);
        let mutations = await store.getAllByServer('mutations', 's1');
        expect(mutations.length).toBe(1);
        expect(mutations[0].body.revision).toBe(5);
        expect((await store.getAllByServer('conflicts', 's1')).length).toBe(0);
    });

    it('keep-server overwrites local cache with the remote version', async () => {
        await resolver.resolve('s1', 'password', 'p1', 'keep-server');

        let record = await cache.getItem('password', 's1', 'p1');
        expect(record.label).toBe('server');
        expect(record.localState).toBe('synced');
    });

    it('duplicate creates a new item and deletes the conflict', async () => {
        await resolver.resolve('s1', 'password', 'p1', 'duplicate');

        let items = await cache.getItems('password', 's1');
        expect(items.length).toBe(2);
        expect(items.filter((i) => i.localState === 'pending').length).toBe(1);
        expect((await store.getAllByServer('conflicts', 's1')).length).toBe(0);
    });
});
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/conflict-resolver.test.js`
Expected: FAIL — `Failed to resolve import "@js/Offline/ConflictResolver"`.

- [ ] **Step 3: Implementacja**

`src/js/Offline/ConflictResolver.js`:

```js
const OPERATION_RE = /^1\.0\/(?:password|folder|tag)\/(create|update|delete|restore)$/;

function operationOf(conflict) {
    let match = OPERATION_RE.exec(conflict.path ?? '');

    return match === null ? null : match[1];
}

// Delete and restore requests carry only id and revision, so a body without content fields cannot be used
// to rebuild or duplicate the item.
function hasContent(local) {
    return local !== null && typeof local === 'object' && (local.label != null || local.password != null);
}

export default class ConflictResolver {

    constructor({store, cache, fetchRemote}) {
        this._store = store;
        this._cache = cache;
        this._fetchRemote = fetchRemote;
        this._running = new Set();
    }

    async list(serverId) {
        return await this._store.getAllByServer('conflicts', serverId);
    }

    async resolve(serverId, itemType, itemId, policy) {
        let key = `${serverId}/${itemType}/${itemId}`;

        // A double click or a second context in this process would otherwise run the policy twice and
        // enqueue the same write twice; the key is taken before the first await so the guard holds.
        if(this._running.has(key)) return {resolved: false};

        this._running.add(key);

        try {
            let conflict = await this._store.get('conflicts', key);

            if(conflict === null) return {resolved: false};

            let remote = await this._fetchRemote(itemType, itemId);

            // Without the server version nothing can be resolved, and resolving anyway would delete the
            // conflict and mark the stale local data as synced.
            if(!remote || typeof remote !== 'object' || remote.id !== itemId) {
                return {resolved: false};
            }

            switch(policy) {
                case 'keep-local':
                    await this._keepLocal(serverId, itemType, itemId, conflict, remote);
                    break;
                case 'keep-server':
                    await this._keepServer(serverId, itemType, itemId, remote);
                    break;
                case 'duplicate':
                    await this._duplicate(serverId, itemType, itemId, conflict, remote);
                    break;
                default:
                    // Falling through would delete the conflict without applying anything and lose the local data.
                    throw new Error(`Unknown conflict policy ${policy}`);
            }

            await this._store.delete('conflicts', key);

            return {resolved: true};
        } finally {
            this._running.delete(key);
        }
    }

    async _keepServer(serverId, itemType, itemId, remote) {
        await this._cache.putItems(itemType, serverId, [remote], 'synced');

        // putItems keeps a pending/conflict state even for a synced write, so accepting the server version
        // has to clear the local state explicitly.
        await this._cache.setLocalState(itemType, serverId, itemId, 'synced');
    }

    async _keepLocal(serverId, itemType, itemId, conflict, remote) {
        let operation = operationOf(conflict);

        // A delete/restore body has no content to update, and replaying it as the original operation is what
        // makes the local intent win; rewriting it to an update would drop the deletion and upload nothing.
        if(operation === 'delete' || operation === 'restore') {
            // The remote revision is the base the server accepts, so it is what makes the queued write win.
            await this._store.put(
                'mutations',
                this._mutation(serverId, conflict.path, conflict.method, {id: itemId, revision: remote.revision})
            );
            await this._cache.setLocalState(itemType, serverId, itemId, 'pending');

            return;
        }

        let local = conflict.local ?? {},
            body = {...local, id: itemId, revision: remote.revision};

        await this._store.put('mutations', this._mutation(serverId, `1.0/${itemType}/update`, 'PATCH', body));

        if(hasContent(local)) {
            await this._cache.putItems(itemType, serverId, [body], 'pending');
        } else {
            // An older conflict without path, or a content-less update, must not overwrite the cached item
            // with a body that would wipe its label, username and password.
            await this._cache.setLocalState(itemType, serverId, itemId, 'pending');
        }
    }

    async _duplicate(serverId, itemType, itemId, conflict, remote) {
        let operation = operationOf(conflict);

        // The recorded body has no content for delete/restore, and duplicating a content-less body would post
        // a blank item. Throwing before the conflict is deleted keeps it around for a usable policy.
        if(operation === 'delete' || operation === 'restore' || !hasContent(conflict.local)) {
            throw new Error('Cannot duplicate a delete/restore conflict');
        }

        let copy = {...conflict.local, id: crypto.randomUUID(), revision: 1};

        await this._store.put('mutations', this._mutation(serverId, `1.0/${itemType}/create`, 'POST', copy));
        await this._cache.putItems(itemType, serverId, [copy], 'pending');
        await this._keepServer(serverId, itemType, itemId, remote);
    }

    _mutation(serverId, path, method, body) {
        let now = Date.now();

        return {
            key       : crypto.randomUUID(),
            serverId,
            path,
            method,
            body,
            attempts  : 0,
            sequence  : now,
            state     : 'pending',
            createdAt : now
        };
    }
}
```

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run tests/offline/conflict-resolver.test.js`
Expected: PASS — 4 testy.

- [ ] **Step 5: Commit**

```bash
git add src/js/Offline/ConflictResolver.js tests/offline/conflict-resolver.test.js
git commit -m "feat(offline): add conflict resolver with three policies"
```

---

### Task 9: Podpięcie do klienta (`OfflineClassLoader` + `ApiRepository`)

**Files:**
- Create: `src/js/Offline/OfflineClassLoader.js`, `tests/offline/offline-class-loader.test.js`
- Modify: `src/js/Repositories/ApiRepository.js:77`

**Interfaces:**
- Consumes: `EnhancedClassLoader` z `passwords-client/enhanced-class-loader`, `OfflineApiRequest.wrap`.
- Produces: `new OfflineClassLoader(overrides, deps)` — podklasa `EnhancedClassLoader`, w której `network.request` zwraca opakowany request.

- [ ] **Step 1: Napisz failing test**

`tests/offline/offline-class-loader.test.js`:

```js
import {describe, it, expect, vi} from 'vitest';
import OfflineClassLoader from '@js/Offline/OfflineClassLoader';

class FakeRequest {
    setPath(v) { this._path = v; return this; }
    setMethod(v) { this._method = v; return this; }
    setData(v) { this._data = v; return this; }
    async _executeRequest() { return new Response('{}', {status: 200}); }
}

function fakeClient() {
    return {getServer: () => ({getId: () => 's1'})};
}

describe('OfflineClassLoader', () => {
    it('wraps network.request instances built from overrides', async () => {
        let cache = {getItems: vi.fn(async () => [{id: 'p1', label: 'cached'}])};
        let deps = {cache, service: {offline: true, enterOffline: vi.fn()}, queue: {}};
        let loader = new OfflineClassLoader({'network.request': FakeRequest}, deps);

        let request = loader.getClass('network.request', fakeClient());
        request.setPath('1.0/password/list');

        let response = await request._executeRequest('u', {});
        expect(await response.json()).toEqual([{id: 'p1', label: 'cached'}]);
        expect(cache.getItems).toHaveBeenCalledWith('password', 's1');
    });

    it('leaves other classes untouched', () => {
        let loader = new OfflineClassLoader({}, {cache: {}, service: {}, queue: {}});
        expect(loader.getClass('network.response', {})).toBeDefined();
    });
});
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/offline-class-loader.test.js`
Expected: FAIL — `Failed to resolve import "@js/Offline/OfflineClassLoader"`.

- [ ] **Step 3: Implementacja**

`src/js/Offline/OfflineClassLoader.js`:

```js
import EnhancedClassLoader from 'passwords-client/enhanced-class-loader';
import {wrap} from '@js/Offline/OfflineApiRequest';

// BasicClassLoader merges the caller overrides over the default map, so installing the wrapper through
// _getDefaultClasses() would be overwritten by ApiRepository's own 'network.request' override. getClass is
// the last seam before a request is handed to the client, hence the override there.
export default class OfflineClassLoader extends EnhancedClassLoader {

    constructor(overrides = {}, deps) {
        super(overrides);
        this._deps = deps;
    }

    getClass(name, ...args) {
        let instance = super.getClass(name, ...args);

        // A failed dependency setup must not disable the client: without dependencies the request stays
        // unwrapped and the extension works uncached.
        if(name !== 'network.request' || !this._deps) return instance;

        return wrap(instance, this._deps);
    }
}
```

Nadpisujemy `getClass`, a nie `_getDefaultClasses()`, bo `BasicClassLoader` konstruktor robi
`Object.assign(this._getDefaultClasses(), classes)` — nadpisania z `ApiRepository` wygrałyby z naszym
wrapperem, gdybyśmy instalowali go w mapie domyślnej.

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run tests/offline/offline-class-loader.test.js`
Expected: PASS — 2 testy.

- [ ] **Step 5: Podłącz w `ApiRepository`**

W `src/js/Repositories/ApiRepository.js` zamień import:

```js
// było:
import EnhancedClassLoader from 'passwords-client/enhanced-class-loader';
// jest:
import OfflineClassLoader from '@js/Offline/OfflineClassLoader';
import OfflineDependencies from '@js/Offline/OfflineDependencies';
```

oraz w `_loadApis()`:

```js
let deps    = await OfflineDependencies.create(),
    classes = new OfflineClassLoader({'model.server': Server, 'logger': ErrorManager}, deps);
```

`src/js/Offline/OfflineDependencies.js` (nowy plik):

```js
import CacheStore from '@js/Offline/CacheStore';
import VaultCache from '@js/Offline/VaultCache';
import MutationQueue from '@js/Offline/MutationQueue';
import OfflineService from '@js/Offline/OfflineService';
import SystemService from '@js/Services/SystemService';

let instance = null;

// Unlock keys live in the session storage area, so they disappear with the browser session and are never
// written to disk. Older platforms have no session area; the service then falls back to its memory store.
function sessionStorage() {
    let area = SystemService.getBrowserApi().storage?.session;
    if(!area) return null;

    return {
        get   : async (key) => (await area.get(key))[key] ?? null,
        set   : async (key, value) => { await area.set({[key]: value}); },
        remove: async (key) => { await area.remove(key); }
    };
}

// The repository is imported lazily because it imports this module; a static import would couple the
// evaluation order of both modules.
async function resolveClient(serverId) {
    let ApiRepository = (await import('@js/Repositories/ApiRepository')).default;

    return await ApiRepository.findById(serverId);
}

export default {
    async create() {
        if(instance !== null) return instance;

        let store = new CacheStore();
        await store.open();

        let cache = new VaultCache(store);

        OfflineService.configure({storage: sessionStorage()});

        instance = {
            store,
            cache,
            service: OfflineService,
            queue  : new MutationQueue({
                store,
                cache,
                send: async (serverId, path, method, body) => {
                    let client  = await resolveClient(serverId),
                        request = client.getRequest(path).setMethod(method).setData(body);

                    // Replay must reach the server directly: the wrapped request would synthesize and
                    // queue the record again as long as the context is offline.
                    request._offlineBypass = true;

                    let response = await request.send();

                    return response.getData();
                }
            })
        };

        return instance;
    }
};
```

- [ ] **Step 6: Build przechodzi**

Run: `npm run build:chrome 2>&1 | tail -5`
Expected: `webpack compiled successfully` (lub brak błędów; ostrzeżenia o rozmiarze są OK).

- [ ] **Step 7: Commit**

```bash
git add src/js/Offline/OfflineClassLoader.js src/js/Offline/OfflineDependencies.js src/js/Repositories/ApiRepository.js tests/offline/offline-class-loader.test.js
git commit -m "feat(offline): wire offline request wrapper into api repository"
```

---

### Task 10: Gałąź offline w obsłudze błędów połączenia

**Files:**
- Modify: `src/js/Helper/ConnectionErrorHelper.js:34-50`
- Test: `tests/offline/connection-error-helper.test.js`

**Interfaces:**
- Consumes: `OfflineService.enterOffline(reason)`, `VaultCache.getItems`.
- Produces: `ConnectionErrorHelper.processError(error, server)` **nie wyłącza serwera** przy błędzie sieci, tylko wchodzi w tryb offline i pokazuje toast `ServerNetworkErrorOffline`.

- [ ] **Step 1: Napisz failing test**

`tests/offline/connection-error-helper.test.js`:

```js
import {describe, it, expect, vi, beforeEach} from 'vitest';

const enterOffline = vi.fn();
const removeServer = vi.fn();

vi.mock('@js/Offline/OfflineService', () => ({default: {enterOffline}}));
vi.mock('@js/Manager/ServerManager', () => ({default: {removeServer}}));
vi.mock('@js/Repositories/ApiRepository', () => ({default: {findById: vi.fn()}}));
vi.mock('@js/Repositories/ServerRepository', () => ({default: {update: vi.fn(), findById: vi.fn()}}));
vi.mock('@js/Services/ToastService', () => ({default: {create: vi.fn(async () => null)}}));
vi.mock('@js/Services/SystemService', () => ({default: {getBrowserApi: () => ({runtime: {}, tabs: {}})}}));
vi.mock('@js/Manager/ErrorManager', () => ({default: {logError: vi.fn(), catch: vi.fn()}}));

describe('ConnectionErrorHelper offline branch', () => {
    beforeEach(() => vi.clearAllMocks());

    it('enters offline mode instead of removing the server', async () => {
        const ConnectionErrorHelper = (await import('@js/Helper/ConnectionErrorHelper')).default;
        const server = {getId: () => 's1', getLabel: () => 'srv', setEnabled: vi.fn(), setStatus: vi.fn()};

        await new ConnectionErrorHelper().processError(new TypeError('Failed to fetch'), server);

        expect(enterOffline).toHaveBeenCalledWith('network');
        expect(removeServer).not.toHaveBeenCalled();
    });
});
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/connection-error-helper.test.js`
Expected: FAIL — `removeServer` zostało wywołane.

- [ ] **Step 3: Zmień implementację**

W `src/js/Helper/ConnectionErrorHelper.js` dodaj import i podmień gałąź `TypeError`:

```js
import OfflineService from '@js/Offline/OfflineService';
```

```js
} else if(error instanceof TypeError && (error.message.substr(0, 12) === 'NetworkError' || error.message === 'Failed to fetch')) {
    if(OfflineService.offline) return;

    OfflineService.enterOffline('network');

    let options = {reload: 'ServerNetworkErrorReload'};

    ToastService.create({message: 'ServerNetworkError', title, tags, options, default: true, ttl: 0, type: 'warning'})
                .then((c) => {
                    if(c) this._reloadServer(server.getId()).catch(ErrorManager.catch);
                })
                .catch(ErrorManager.catch);

    return;
}
```

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run tests/offline/connection-error-helper.test.js`
Expected: PASS — 1 test.

- [ ] **Step 5: Commit**

```bash
git add src/js/Helper/ConnectionErrorHelper.js tests/offline/connection-error-helper.test.js
git commit -m "feat(offline): enter offline mode on network errors instead of disabling server"
```

---

### Task 11: `OfflineSession` — odblokowanie bez serwera

**Files:**
- Create: `src/js/Offline/OfflineSession.js`, `tests/offline/offline-session.test.js`
- Modify: `src/js/Manager/ServerManager.js` (ścieżka autoryzacji)

**Interfaces:**
- Consumes: `VaultCache.getKeychain`, `OfflineService.getUnlock/setUnlock`, `client` (`getSession().setAuthorized(true)`), `client.getDefaultEncryption()`.
- Produces: `new OfflineSession({cache, service})` z `canUnlockOffline(serverId)`, `unlock(client, password)` → `Promise<boolean>`, `cacheKeychain(client, password)` → `Promise<void>`.

- [ ] **Step 1: Napisz failing test**

`tests/offline/offline-session.test.js`:

```js
import {describe, it, expect, vi} from 'vitest';
import {OfflineSession} from '@js/Offline/OfflineSession';

function fakeClient({keychain = 'cipher', unlocked = null} = {}) {
    let encryption = {
        enabled   : false,
        setKeychain: vi.fn(function (text, password) { this.enabled = true; }),
        getKeychain: vi.fn(() => 'new-cipher'),
        keys       : ['k1']
    };

    return {
        encryption,
        getDefaultEncryption: () => encryption,
        getSession          : () => ({setAuthorized: vi.fn(), getAuthorized: () => true}),
        getServer           : () => ({getId: () => 's1'}),
        isAuthorized        : () => encryption.enabled,
        keychain
    };
}

describe('OfflineSession', () => {
    it('unlocks with stored keys without a password', async () => {
        let cache = {getKeychain: vi.fn(async () => 'cipher')},
            service = {getUnlock: vi.fn(async () => ['k1'])},
            session = new OfflineSession({cache, service}),
            client = fakeClient();

        expect(await session.unlock(client, null)).toBe(true);
        expect(client.getDefaultEncryption().setKeychain).toHaveBeenCalledWith('cipher', null);
    });

    it('requires a password when the unlock material expired', async () => {
        let cache = {getKeychain: vi.fn(async () => 'cipher')},
            service = {getUnlock: vi.fn(async () => null), setUnlock: vi.fn()},
            session = new OfflineSession({cache, service}),
            client = fakeClient();

        expect(await session.unlock(client, null)).toBe(false);
        expect(await session.unlock(client, 'pw')).toBe(true);
        expect(client.getDefaultEncryption().setKeychain).toHaveBeenCalledWith('cipher', 'pw');
    });

    it('reports false when there is no cached keychain', async () => {
        let cache = {getKeychain: vi.fn(async () => null)},
            service = {getUnlock: vi.fn(async () => ['k1'])},
            session = new OfflineSession({cache, service});

        expect(await session.unlock(fakeClient(), null)).toBe(false);
    });
});
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/offline-session.test.js`
Expected: FAIL — `Failed to resolve import "@js/Offline/OfflineSession"`.

- [ ] **Step 3: Implementacja**

`src/js/Offline/OfflineSession.js`:

```js
// libsodium is initialised lazily inside the client library. A wait that never settles would stall the
// authorisation queue, so every readiness wait gives up instead of hanging.
const READY_TIMEOUT = 2000;

function randomPassword() {
    let bytes = crypto.getRandomValues(new Uint8Array(32));

    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

class OfflineSession {

    /**
     *
     * @param {VaultCache} cache
     * @param {OfflineService} service
     */
    constructor({cache, service}) {
        this._cache = cache;
        this._service = service;
    }

    /**
     *
     * @param {String} serverId
     * @return {Promise<Boolean>}
     */
    async canUnlockOffline(serverId) {
        return (await this._cache.getKeychain(serverId)) !== null;
    }

    /**
     * Unlocks the cached keychain of the server, either with a password or with the unlock material that a
     * previous password unlock stored for the current session.
     *
     * @param {PasswordsClient} client
     * @param {(String|null)} password
     * @return {Promise<Boolean>}
     */
    async unlock(client, password = null) {
        let serverId = client.getServer().getId(),
            text     = await this._cache.getKeychain(serverId);

        if(text === null) return false;

        let material = await this._service.getUnlock(serverId) ?? null,
            keychain = null;

        if(material !== null) {
            keychain = await this._import(client, material.text, material.password);
            // Material that no longer imports is worthless; dropping it makes the next attempt ask for the
            // password instead of retrying the same broken copy forever.
            if(keychain === null) await this._service.clearUnlock(serverId);
        }

        if(keychain === null && password !== null && password !== '') {
            keychain = await this._import(client, text, password);
            if(keychain !== null && !await this._storeUnlock(serverId, keychain, password)) return false;
        }

        if(keychain === null) return false;

        let encryption = client.getCseV1Encryption();
        encryption.setKeychain(keychain);

        if(!await this._within(() => encryption.ready())) return false;

        client.getSession().setAuthorized(true);

        return true;
    }

    /**
     * Stores the keychain of an authorised client, so the vault can be unlocked without the server later.
     *
     * @param {PasswordsClient} client
     * @param {(String|null)} password not used: the client re-encrypts the keychain with the password it was
     *                                      imported with, so `export()` needs no password from the caller
     * @return {Promise<void>}
     */
    async cacheKeychain(client, password = null) {
        let keychain = client.getCseV1Encryption().getKeychain();

        if(keychain === null) return;

        // The online keychain imports its text from a sodium microtask. Exporting before that import
        // finished would cache a keychain without keys, so wait for the keychain instead of the encryption
        // service, which is ready before the import runs.
        if(!await this._within(() => keychain.ready())) return;

        let serverId = client.getServer().getId();

        if(keychain.listKeys().length === 0) {
            console.warn('Skipped caching an empty keychain', serverId);

            return;
        }

        await this._cache.setKeychain(serverId, keychain.export());

        // A freshly cached keychain supersedes any unlock shortcut: after a new authorisation the keychain
        // may hold keys that the stored copy does not know, and restoring it would hide the newest items.
        await this._service.clearUnlock(serverId);
    }

    /**
     * The client library imports keychains from its own sodium scheduler, which turns a wrong password into
     * an unhandled rejection and a keychain that never becomes ready. Importing synchronously once sodium is
     * up gives a deterministic answer: a wrong password throws and the caller gets null.
     *
     * @param {PasswordsClient} client
     * @param {(String|null)} text
     * @param {(String|null)} password
     * @return {Promise<(CSEv1Keychain|null)>}
     * @private
     */
    async _import(client, text, password) {
        if(!await this._within(() => client.getClass('service.encryption').ready())) return null;

        try {
            let keychain = client.getClass('keychain.csev1', null, password);
            keychain.import(text);

            return keychain;
        } catch(e) {
            return null;
        }
    }

    /**
     * Keeps a copy of the unlocked keychain that can be imported without the user password for one unlock
     * TTL. The keychain is re-keyed to a throwaway session password for the export and re-keyed back in
     * `finally`: a keychain left under a password nobody knows could never produce a usable keychain text
     * again, so that case drops the unlock material and refuses the unlock.
     *
     * @param {String} serverId
     * @param {CSEv1Keychain} keychain
     * @param {String} password
     * @return {Promise<Boolean>}
     * @private
     */
    async _storeUnlock(serverId, keychain, password) {
        let sessionPassword = randomPassword(),
            text            = null,
            restored        = false;

        try {
            keychain.setPassword(sessionPassword);
            text = keychain.export();
        } catch(e) {
            // A failed export only costs the unlock shortcut; the imported keychain itself is intact.
            text = null;
        } finally {
            try {
                keychain.setPassword(password);
                restored = true;
            } catch(e) {}
        }

        if(!restored) {
            await this._service.clearUnlock(serverId);

            return false;
        }

        if(text === null) return true;

        try {
            await this._service.setUnlock(serverId, {text, password: sessionPassword}, this._service.unlockTtl());
        } catch(e) {
            // Losing the shortcut only costs the user another password prompt.
        }

        return true;
    }

    /**
     * libsodium is initialised lazily inside the client library and the encryption turns ready from a
     * microtask, so both waits are bounded: a wait that never settles would stall the authorisation queue.
     *
     * @param {Function} callback
     * @return {Promise<Boolean>}
     * @private
     */
    async _within(callback) {
        let timer   = null,
            timeout = new Promise((resolve) => {
                timer = setTimeout(() => resolve(false), READY_TIMEOUT);
            });

        try {
            return await Promise.race([Promise.resolve().then(callback).then(() => true), timeout]);
        } catch(e) {
            return false;
        } finally {
            clearTimeout(timer);
        }
    }
}

export {OfflineSession};
export default OfflineSession;
```

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run tests/offline/offline-session.test.js`
Expected: PASS — 3 testy.

- [ ] **Step 5: Podłącz w `ServerManager`**

W `src/js/Manager/ServerManager.js`, w `addServer()` po nieudanej autoryzacji dodaj fallback offline. Konkretnie: w miejscu, gdzie wywoływane jest `authHelper.authorize()` i wynik jest `false`, wstaw:

```js
// Zrealizowane w ServerManager.addServer()/._addOfflineServer(): gdy requirement check
// albo autoryzacja nie przejdzie, a OfflineService.offline jest true, próbujemy
// odblokowania z cache (najpierw fast path z TTL, potem prompt o hasło z pętlą ponowień),
// a po sukcesie registerOfflineServer() ustawia status, _servers, _authState i emituje
// 'server:added'. Usunięcie serwera czyści cache przez _purgeOfflineData().
```

`_makeOfflineAuthItem(server)` tworzy `AuthorisationItem` z `setTask({server: server.getId(), label: server.getLabel(), password: true, offline: true, token: false, providers: []})`, a UI popupu (Task 12) po zebraniu hasła woła:

```js
await offline.unlock(client, password);
```

- [ ] **Step 6: Build przechodzi**

Run: `npm run build:chrome 2>&1 | tail -5`
Expected: brak błędów kompilacji.

- [ ] **Step 7: Commit**

```bash
git add src/js/Offline/OfflineSession.js src/js/Manager/ServerManager.js tests/offline/offline-session.test.js
git commit -m "feat(offline): unlock vault offline from cached keychain"
```

---

### Task 12: Replay, timeout i UI offline

**Files:**
- Create: `src/vue/Components/Popup/OfflineBanner.vue`, `src/js/Manager/ReplayManager.js`
- Modify: `src/vue/App/Popup.vue`, `src/js/App/Background.js`, `src/platform/generic/_locales/en/messages.json`

**Interfaces:**
- Consumes: `OfflineService`, `OfflineDependencies` (`queue`), eventy `offline:enter` / `offline:leave`.
- Produces: `ReplayManager.init()` — subskrybuje `offline:leave` i `session:authorized`, woła `queue.replay(serverId)`; `OfflineBanner.vue` — pokazuje stan i licznik kolejki.

- [ ] **Step 1: Napisz failing test**

`tests/offline/replay-manager.test.js`:

```js
import {describe, it, expect, vi} from 'vitest';
import {ReplayManager} from '@js/Manager/ReplayManager';

describe('ReplayManager', () => {
    it('replays every enabled server when back online', async () => {
        let replay = vi.fn(async () => ({sent: 1, failed: 0, conflicts: 0}));
        let manager = new ReplayManager({
            queue   : {replay},
            servers : async () => [{getId: () => 's1'}, {getId: () => 's2'}],
            subscribe: vi.fn(),
            service : {leaveOffline: vi.fn(), offline: false}
        });

        let result = await manager.run();

        expect(replay.mock.calls.map((c) => c[0])).toEqual(['s1', 's2']);
        expect(result.sent).toBe(2);
        expect(result.failed).toBe(0);
    });
});
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/replay-manager.test.js`
Expected: FAIL — `Failed to resolve import "@js/Manager/ReplayManager"`.

- [ ] **Step 3: Implementacja `ReplayManager`**

`src/js/Manager/ReplayManager.js`:

```js
import {subscribe} from '@js/Event/Events';
import ErrorManager from '@js/Manager/ErrorManager';
import OfflineService from '@js/Offline/OfflineService';
import OfflineDependencies from '@js/Offline/OfflineDependencies';
import ServerRepository from '@js/Repositories/ServerRepository';

class ReplayManager {

    constructor({queue, servers, subscribe: subscribeFn, service} = {}) {
        this._queue = queue;
        this._servers = servers;
        this._subscribe = subscribeFn;
        this._service = service;
    }

    async init() {
        let deps = await OfflineDependencies.create();

        this._queue = this._queue ?? deps.queue;
        this._servers = this._servers ?? (async () => ServerRepository.findAll());
        this._subscribe = this._subscribe ?? subscribe;
        this._service = this._service ?? OfflineService;

        this._subscribe('offline:leave', () => { this.run().catch(ErrorManager.catch); });
        this._subscribe('session:authorized', () => { this.run().catch(ErrorManager.catch); });
    }

    async run() {
        let result = {sent: 0, failed: 0, conflicts: 0, dead: 0};

        for(let server of await this._servers()) {
            let partial = await this._queue.replay(server.getId());

            result.sent += partial.sent;
            result.failed += partial.failed;
            result.conflicts += partial.conflicts;
            result.dead += partial.dead ?? 0;
        }

        return result;
    }
}

export {ReplayManager};
export default new ReplayManager();
```

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run tests/offline/replay-manager.test.js`
Expected: PASS — 1 test.

- [ ] **Step 5: Komponent bannera**

`src/vue/Components/Popup/OfflineBanner.vue`:

```vue
<template>
    <div class="offline-banner" v-if="offline">
        <span class="label">{{ $t('OfflineBannerLabel') }}</span>
        <span class="pending" v-if="pending > 0">{{ pending }}</span>
        <a href="#" class="sync" @click.prevent="sync">{{ $t('OfflineBannerSync') }}</a>
    </div>
</template>

<script>
    import OfflineService from '@js/Offline/OfflineService';
    import ReplayManager from '@js/Manager/ReplayManager';
    import OfflineDependencies from '@js/Offline/OfflineDependencies';
    import {subscribe} from '@js/Event/Events';

    export default {
        data() {
            return {offline: OfflineService.offline, pending: 0};
        },
        mounted() {
            subscribe('offline:enter', () => { this.offline = true; this.refresh(); });
            subscribe('offline:leave', () => { this.offline = false; this.pending = 0; });
            this.refresh();
        },
        methods: {
            async refresh() {
                let deps = await OfflineDependencies.create(),
                    servers = await (await import('@js/Repositories/ServerRepository')).default.findAll();

                let counts = await Promise.all(servers.map((s) => deps.queue.pendingCount(s.getId())));
                this.pending = counts.reduce((a, b) => a + b, 0);
            },
            async sync() {
                await ReplayManager.run();
                await this.refresh();
            }
        }
    };
</script>

<style lang="scss">
    .offline-banner {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 4px 8px;
        font-size: 12px;
        background: var(--warning, #b8860b);
        color: #fff;
    }
</style>
```

W `src/vue/App/Popup.vue` dodaj import i rejestrację komponentu oraz `<offline-banner />` jako pierwszy element szablonu:

```js
import OfflineBanner from '@vue/Components/Popup/OfflineBanner';
// w components: {..., 'offline-banner': OfflineBanner}
```

- [ ] **Step 5b: Synchronizacja stanu offline między kontekstami**

`OfflineService` żyje w module, więc instancja w service workerze i instancja w popupie to dwa różne obiekty — flaga ustawiona w tle nie jest widoczna w popupie. Stan musi jechać przez `chrome.storage.session` (MV3 rozgłasza `onChanged` między kontekstami).

W `src/js/Offline/OfflineService.js` dodaj zapis stanu i nasłuch:

```js
    async enterOffline(reason = 'unknown') {
        if(this._offline) return;

        this._offline = true;
        this._reason = reason;
        await this._setItem('offline.state', {offline: true, reason});
        this._emit('offline:enter', {reason});
    }

    async leaveOffline() {
        if(!this._offline) return;

        this._offline = false;
        this._reason = null;
        await this._setItem('offline.state', {offline: false, reason: null});
        this._emit('offline:leave');
    }

    applyRemoteState(state) {
        if(!state) return;

        let wasOffline = this._offline;
        this._offline = state.offline === true;
        this._reason = state.reason ?? null;

        if(wasOffline !== this._offline) {
            this._emit(this._offline ? 'offline:enter' : 'offline:leave', {reason: this._reason, remote: true});
        }
    }

    async loadState() {
        this.applyRemoteState(await this._getItem('offline.state'));

        return this._offline;
    }
```

W `OfflineBanner.vue` zamień `mounted()` na wersję, która najpierw czyta stan, a potem słucha `onChanged`:

```js
        async mounted() {
            subscribe('offline:enter', () => { this.offline = true; this.refresh(); });
            subscribe('offline:leave', () => { this.offline = false; this.pending = 0; });

            await OfflineService.loadState();
            this.offline = OfflineService.offline;

            let area = (await import('@js/Services/SystemService')).default.getBrowserApi().storage?.session;
            area?.onChanged.addListener((changes) => {
                if(changes['offline.state']) OfflineService.applyRemoteState(changes['offline.state'].newValue);
            });

            this.refresh();
        },
```

Uwaga: `enterOffline`/`leaveOffline` stają się `async`; wołający (`ConnectionErrorHelper`, `OfflineApiRequest`) nie mogą na nich czekać w ścieżce błędu — wywołanie bez `await` jest w porządku (zapis do storage jest best-effort).

- [ ] **Step 6: Tłumaczenia**

W `src/platform/generic/_locales/en/messages.json` dodaj trzy wpisy (zachowaj format pliku):

```json
"OfflineBannerLabel": {"message": "Offline — showing cached data"},
"OfflineBannerSync": {"message": "Sync now"}
```

Uwaga: klucze muszą trafić do `src/platform/generic/_locales/en/messages.json`; pozostałe 23 lokalizacje nie są
tłumaczone w ramach tego zadania (`default_locale: en`). Nie dodajemy kluczy, które nie są nigdzie użyte —
w toastach offline używamy istniejących `ServerNetworkError` i `ServerNetworkErrorReload`, aby uniknąć
nietłumaczonych napisów.

- [ ] **Step 7: Uruchom testy i build**

Run: `npx vitest run && npm run build:chrome 2>&1 | tail -5`
Expected: wszystkie testy PASS, build bez błędów.

- [ ] **Step 8: Smoke test manualny**

1. `chrome://extensions` → Developer mode → Load unpacked → `build/`.
2. Otwórz popup, odblokuj hasłem (online) — dane się wczytują.
3. DevTools → Network → Offline. Otwórz popup: widoczne hasła, banner offline.
4. Dodaj wpis offline, edytuj istniejący, usuń inny.
5. Wyłącz Offline w DevTools: banner znika, licznik spada do 0.
6. Zaloguj się na Nextcloud w przeglądarce i sprawdź, że wszystkie trzy zmiany są na serwerze.
7. Restart przeglądarki → popup wymaga hasła (materiał odblokowania wyczyszczony).

- [ ] **Step 9: Commit**

```bash
git add src/js/Manager/ReplayManager.js src/vue/Components/Popup/OfflineBanner.vue src/vue/App/Popup.vue src/platform/generic/_locales/en/messages.json tests/offline/replay-manager.test.js
git commit -m "feat(offline): replay queue on reconnect and show offline banner"
```

---

## Znane ograniczenia po Task 7 (świadomie odroczone)

- **Brak opóźnienia między próbami.** Retryable błąd (5xx/429/401/403/412) zatrzymuje replay bez zużywania
  próby, ale bez `nextAttemptAt` — kolejna próba następuje przy kolejnym wyzwalaczu (powrót sieci,
  autoryzacja sesji, ręczny „sync now”). Kolejka nie gubi wtedy danych, ale nie ma też harmonogramu.
- **`create` nie jest idempotentny po stronie serwera.** Jeśli żądanie dotarło, a odpowiedź przepadła,
  ponowny replay utworzy drugi wpis. Rozwiązaniem jest klucz idempotencji po stronie API — poza zakresem.
- **`update` nie wykrywa konfliktu.** `revision` jest `writeable: false`, więc PATCH nie niesie rewizji
  i serwer nie może odrzucić nieświeżego zapisu. Konflikty wykrywamy realnie tylko dla `delete`/`restore`
  (oraz dla 409). Ostatni zapis wygrywa — to świadomy kompromis v1.
- **412 jest traktowane jako retryable, nie jako konflikt.** Aplikacja używa `PreconditionFailedError`
  także jako sygnału sesji, więc automatyczne mapowanie 412 → konflikt byłoby ryzykowne.

## Self-review planu

**Pokrycie specu:**

| Wymaganie specu | Task |
|---|---|
| Punkt zaczepienia `network.request`, zero zmian w paczce | 9 |
| Cache odczytu (list/find/show) | 5 |
| Zapisy offline (create/update/delete/restore) | 6 |
| `idMap` temp → real | 7 |
| Konflikty + trzy polityki | 7, 8 |
| S2 (klucze w `chrome.storage.session` + TTL) | 4, 11 |
| Offline unlock bez serwera | 11 |
| 401 nigdy offline | 10 (gałąź `UnauthorizedError` bez zmian) |
| Timeout 10 s | 5 (`withTimeout`) |
| Błąd sieci nie wyłącza serwera | 10 |
| Purge cache per serwer | 3, 11 |
| UI: banner, licznik, sync | 12 |
| TTL odczytu 7 dni | 3 (`isStale`) |

**Znane luki, świadomie poza planem:** `Task 11 Step 5` wymaga decyzji UI o formularzu hasła offline — używamy istniejącego komponentu `Authorisation` z popupu, więc nie tworzymy nowego formularza.

**Spójność nazw:** `VaultCache.getRecord` / `putItems(type, serverId, items, localState)` / `setLocalState` / `setIdMap` / `getIdMap` / `purgeServer` — używane identycznie w Task 3, 6, 7, 8, 11. `MutationQueue.enqueue/replay/pendingCount/list` — Task 7, 8, 12. `OfflineService.offline/enterOffline/leaveOffline/getUnlock/setUnlock/unlockTtl` — Task 4, 5, 10, 11, 12.
