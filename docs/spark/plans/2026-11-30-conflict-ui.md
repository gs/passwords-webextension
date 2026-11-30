# UI konfliktów offline — plan implementacji

> **For agentic workers:** REQUIRED SUB-SKILL: Use spark:subagent-driven-development (recommended) or spark:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Użytkownik widzi w opcjach rozszerzenia konflikty zapisów offline i dead-lettery, i może je rozstrzygnąć bez ręcznego grzebania w IndexedDB.

**Architecture:** Nowa zakładka w options page (osobny kontekst, więc bez dostępu do klienta API) rozmawia z service workerem przez dwa nowe kontrolery: `offline.conflicts.list` i `offline.conflicts.resolve`. Rozstrzyganie robi istniejący `ConflictResolver` w tle, gdzie żyją klienci API i kolejka.

**Tech Stack:** Vue 2 (options page), `MessageService`, IndexedDB (`store` `conflicts`/`mutations`), Vitest.

## Global Constraints

- Brak nowych zależności runtime; `passwords-client` nie może być modyfikowany ani vendorowany.
- Wszystkie nowe stringi UI: nowe klucze tylko w `src/platform/generic/_locales/en/messages.json` (pozostałe lokalizacje dziedziczą z `en`).
- Komentarze po angielsku; kod produkcyjny w `src/js/Offline/`, `src/js/Controller/Offline/`, `src/vue/Components/Options/`.
- `ConflictResolver` i `MutationQueue` nie zmieniają istniejących sygnatur — nowe metody są additywne.
- Testy: `npx vitest run` musi być zielone po każdym zadaniu; `npm run build:chrome` bez błędów.

---

### Task 1: Akcje na dead-letterach i sprzątanie cache

**Files:**
- Modify: `src/js/Offline/VaultCache.js` (nowa metoda `removeItem`)
- Modify: `src/js/Offline/ConflictResolver.js` (`retry`, `discard`, `_mutationsFor`)
- Test: `tests/offline/vault-cache.test.js`, `tests/offline/conflict-resolver.test.js`

**Interfaces:**
- Produces: `VaultCache.removeItem(type, serverId, id)` → `Promise<boolean>` (czy rekord istniał); `ConflictResolver.retry(serverId, itemType, itemId)` → `Promise<{resolved: boolean}>`; `ConflictResolver.discard(serverId, itemType, itemId)` → `Promise<{resolved: boolean}>`.

- [ ] **Step 1: Testy (najpierw czerwone)**

`tests/offline/vault-cache.test.js` — dopisz:

```js
    it('removes a single cached item', async () => {
        await cache.putItems('password', 's1', [{id: 'p1'}, {id: 'p2'}]);

        expect(await cache.removeItem('password', 's1', 'p1')).toBe(true);
        expect(await cache.getItem('password', 's1', 'p1')).toBe(null);
        expect(await cache.getItem('password', 's1', 'p2')).not.toBe(null);
        expect(await cache.removeItem('password', 's1', 'p1')).toBe(false);
    });
```

`tests/offline/conflict-resolver.test.js` — dopisz (użyj istniejącego setupu pliku: realny `CacheStore` + `VaultCache`, stub `fetchRemote`):

```js
    it('retries a dead-lettered write', async () => {
        await store.put('mutations', {
            key: 'm1', serverId: 's1', path: '1.0/password/update', method: 'PATCH',
            body: {id: 'p1', label: 'local'}, attempts: 5, state: 'dead', createdAt: 1
        });
        await store.put('conflicts', {
            key: 's1/password/p1', serverId: 's1', itemType: 'password', itemId: 'p1',
            local: {id: 'p1', label: 'local'}, remote: null, dead: true, detectedAt: 1
        });

        expect(await resolver.retry('s1', 'password', 'p1')).toEqual({resolved: true});

        let [mutation] = await store.getAllByServer('mutations', 's1');
        expect(mutation.state).toBe('pending');
        expect(mutation.attempts).toBe(0);
        expect((await store.getAllByServer('conflicts', 's1')).length).toBe(0);
    });

    it('discards a dead-lettered write and its cached item', async () => {
        await cache.putItems('password', 's1', [{id: 'p1', label: 'local'}]);
        await store.put('mutations', {
            key: 'm1', serverId: 's1', path: '1.0/password/update', method: 'PATCH',
            body: {id: 'p1'}, attempts: 5, state: 'dead', createdAt: 1
        });
        await store.put('conflicts', {
            key: 's1/password/p1', serverId: 's1', itemType: 'password', itemId: 'p1',
            local: {id: 'p1'}, remote: null, dead: true, detectedAt: 1
        });

        expect(await resolver.discard('s1', 'password', 'p1')).toEqual({resolved: true});

        expect(await store.getAllByServer('mutations', 's1')).toEqual([]);
        expect((await store.getAllByServer('conflicts', 's1')).length).toBe(0);
        expect(await cache.getItem('password', 's1', 'p1')).toBe(null);
    });

    it('returns resolved false for actions on unknown entries', async () => {
        expect(await resolver.retry('s1', 'password', 'nope')).toEqual({resolved: false});
        expect(await resolver.discard('s1', 'password', 'nope')).toEqual({resolved: false});
    });
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/vault-cache.test.js tests/offline/conflict-resolver.test.js`
Expected: FAIL — `cache.removeItem is not a function`, `resolver.retry is not a function`.

- [ ] **Step 3: Implementacja**

`src/js/Offline/VaultCache.js` — dopisz po `setLocalState`:

```js
    async removeItem(type, serverId, id) {
        let key = `${serverId}/${id}`,
            record = await this._store.get(STORE_BY_TYPE[type], key);

        if(record === null) return false;

        await this._store.delete(STORE_BY_TYPE[type], key);

        return true;
    }
```

`src/js/Offline/ConflictResolver.js` — dopisz po `resolve`:

```js
    async retry(serverId, itemType, itemId) {
        let conflict = await this._store.get('conflicts', `${serverId}/${itemType}/${itemId}`);

        if(conflict === null) return {resolved: false};

        for(let record of await this._mutationsFor(serverId, itemId)) {
            record.attempts = 0;
            record.state = 'pending';
            await this._store.put('mutations', record);
        }

        await this._cache.setLocalState(itemType, serverId, itemId, 'pending');
        await this._store.delete('conflicts', `${serverId}/${itemType}/${itemId}`);

        return {resolved: true};
    }

    async discard(serverId, itemType, itemId) {
        let conflict = await this._store.get('conflicts', `${serverId}/${itemType}/${itemId}`);

        if(conflict === null) return {resolved: false};

        for(let record of await this._mutationsFor(serverId, itemId)) {
            await this._store.delete('mutations', record.key);
        }

        await this._cache.removeItem(itemType, serverId, itemId);
        await this._store.delete('conflicts', `${serverId}/${itemType}/${itemId}`);

        return {resolved: true};
    }

    async _mutationsFor(serverId, itemId) {
        let records = await this._store.getAllByServer('mutations', serverId);

        return records.filter((record) => record.body?.id === itemId);
    }
```

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run`
Expected: PASS — 139 + 4 nowe testy.

- [ ] **Step 5: Commit**

```bash
git add src/js/Offline/VaultCache.js src/js/Offline/ConflictResolver.js tests/offline/
git commit -m "feat(offline): add retry and discard actions for dead-lettered writes"
```

---

### Task 2: Kontrolery `offline.conflicts.*`

**Files:**
- Create: `src/js/Controller/Offline/Conflicts/List.js`, `src/js/Controller/Offline/Conflicts/Resolve.js`
- Modify: `src/js/Manager/ControllerManager.js` (rejestracja dwóch wiadomości, wzorem `offline.status.get` / `offline.sync`)
- Test: `tests/offline/conflicts-controller.test.js`

**Interfaces:**
- Consumes: `ConflictResolver` (`list`, `resolve`, `retry`, `discard`), `OfflineDependencies.create()`, `ServerRepository.findAll()`, `ApiRepository.findById(serverId)`.
- Produces: wiadomość `offline.conflicts.list` → `{conflicts: Array}`; `offline.conflicts.resolve` z payloadem `{serverId, itemType, itemId, action}` gdzie `action ∈ {'keep-local','keep-server','duplicate','retry','discard'}` → `{success: Boolean, resolved: Boolean}`. Każdy wpis listy: `{serverId, serverLabel, itemType, itemId, label, operation, dead, detectedAt}`.

- [ ] **Step 1: Test (czerwony)**

`tests/offline/conflicts-controller.test.js`:

```js
import {describe, it, expect, vi, beforeEach} from 'vitest';

const findAll = vi.fn();
const resolverCalls = [];

vi.mock('@js/Repositories/ServerRepository', () => ({default: {findAll}}));
vi.mock('@js/Offline/OfflineDependencies', () => ({
    default: {
        create: async () => ({resolver: {
            list          : async (serverId) => [{itemType: 'password', itemId: 'p1', local: {label: 'Mail'}, path: '1.0/password/update', dead: false, detectedAt: 1}],
            resolve       : async (...args) => { resolverCalls.push(['resolve', ...args]); return {resolved: true}; },
            retry         : async (...args) => { resolverCalls.push(['retry', ...args]); return {resolved: true}; },
            discard       : async (...args) => { resolverCalls.push(['discard', ...args]); return {resolved: true}; }
        }})
    }
}));

beforeEach(() => {
    resolverCalls.length = 0;
    findAll.mockResolvedValue([{getId: () => 's1', getLabel: () => 'Cloud'}]);
});

function reply() {
    return {setType: (t) => replyObj.type = t, setPayload: (p) => replyObj.payload = p};
}
let replyObj;

describe('offline.conflicts.list', () => {
    it('lists conflicts across servers with a readable label', async () => {
        replyObj = {setType(){return this;}, setPayload(p){this.payload = p; return this;}};
        const List = (await import('@js/Controller/Offline/Conflicts/List')).default;

        await new List().execute({}, replyObj);

        expect(replyObj.payload.conflicts).toEqual([
            {serverId: 's1', serverLabel: 'Cloud', itemType: 'password', itemId: 'p1', label: 'Mail', operation: 'update', dead: false, detectedAt: 1}
        ]);
    });
});

describe('offline.conflicts.resolve', () => {
    it('routes keep-server to resolve()', async () => {
        replyObj = {setType(){return this;}, setPayload(p){this.payload = p; return this;}};
        const Resolve = (await import('@js/Controller/Offline/Conflicts/Resolve')).default;

        await new Resolve().execute({getPayload: () => ({serverId: 's1', itemType: 'password', itemId: 'p1', action: 'keep-server'})}, replyObj);

        expect(resolverCalls[0].slice(0, 4)).toEqual(['resolve', 's1', 'password', 'p1']);
        expect(replyObj.payload).toEqual({success: true, resolved: true});
    });

    it('routes retry and discard to their own methods', async () => {
        const Resolve = (await import('@js/Controller/Offline/Conflicts/Resolve')).default;

        for(let action of ['retry', 'discard']) {
            replyObj = {setType(){return this;}, setPayload(p){this.payload = p; return this;}};
            await new Resolve().execute({getPayload: () => ({serverId: 's1', itemType: 'password', itemId: 'p1', action})}, replyObj);
        }

        expect(resolverCalls.map((c) => c[0])).toEqual(['retry', 'discard']);
    });

    it('never rejects on an unknown action', async () => {
        replyObj = {setType(){return this;}, setPayload(p){this.payload = p; return this;}};
        const Resolve = (await import('@js/Controller/Offline/Conflicts/Resolve')).default;

        await new Resolve().execute({getPayload: () => ({serverId: 's1', itemType: 'password', itemId: 'p1', action: 'nuke'})}, replyObj);

        expect(replyObj.payload.success).toBe(false);
    });
});
```

- [ ] **Step 2: Uruchom — musi paść**

Run: `npx vitest run tests/offline/conflicts-controller.test.js`
Expected: FAIL — moduły kontrolerów nie istnieją.

- [ ] **Step 3: Implementacja**

`src/js/Controller/Offline/Conflicts/List.js`:

```js
import AbstractController from '@js/Controller/AbstractController';
import OfflineDependencies from '@js/Offline/OfflineDependencies';
import ServerRepository from '@js/Repositories/ServerRepository';
import ErrorManager from '@js/Manager/ErrorManager';

const OPERATION_RE = /^1\.0\/(?:password|folder|tag)\/(create|update|delete|restore)$/;

export default class List extends AbstractController {

    /**
     * Lists unresolved offline writes. The options page has no resolver of its own, so the store is read here.
     *
     * @param {Message} message
     * @param {Message} reply
     */
    async execute(message, reply) {
        reply.setType('offline.conflicts').setPayload({conflicts: await this._getConflicts()});
    }

    async _getConflicts() {
        try {
            let {resolver} = await OfflineDependencies.create(),
                servers = await ServerRepository.findAll(),
                lists = await Promise.all(servers.map((server) => this._forServer(resolver, server)));

            return lists.flat().sort((a, b) => a.detectedAt - b.detectedAt);
        } catch(error) {
            ErrorManager.logError(error);

            return [];
        }
    }

    async _forServer(resolver, server) {
        let conflicts = await resolver.list(server.getId());

        return conflicts.map((conflict) => {
            let match = OPERATION_RE.exec(conflict.path ?? '');

            return {
                serverId   : server.getId(),
                serverLabel: server.getLabel(),
                itemType   : conflict.itemType,
                itemId     : conflict.itemId,
                label      : conflict.local?.label ?? conflict.local?.id ?? conflict.itemId,
                operation  : match === null ? null : match[1],
                dead       : conflict.dead === true,
                detectedAt : conflict.detectedAt ?? 0
            };
        });
    }
}
```

`src/js/Controller/Offline/Conflicts/Resolve.js`:

```js
import AbstractController from '@js/Controller/AbstractController';
import OfflineDependencies from '@js/Offline/OfflineDependencies';
import ApiRepository from '@js/Repositories/ApiRepository';
import ErrorManager from '@js/Manager/ErrorManager';

const POLICIES = ['keep-local', 'keep-server', 'duplicate'];
const ACTIONS = ['retry', 'discard'];

export default class Resolve extends AbstractController {

    /**
     * Applies the user's choice for one conflict. Policies need the server version, dead-letter actions do not.
     *
     * @param {Message} message
     * @param {Message} reply
     */
    async execute(message, reply) {
        reply.setType('offline.conflicts.resolved').setPayload(await this._resolve(message.getPayload()));
    }

    async _resolve({serverId, itemType, itemId, action} = {}) {
        try {
            let {store, cache} = await OfflineDependencies.create(),
                resolver = new (await import('@js/Offline/ConflictResolver')).default({
                    store,
                    cache,
                    fetchRemote: (type, id) => this._fetchRemote(serverId, type, id)
                });

            if(ACTIONS.includes(action)) return await resolver[action](serverId, itemType, itemId);
            if(POLICIES.includes(action)) return await resolver.resolve(serverId, itemType, itemId, action);

            return {success: false, resolved: false, message: `Unknown action ${action}`};
        } catch(error) {
            ErrorManager.logError(error);

            return {success: false, resolved: false, message: error.message};
        }
    }

    async _fetchRemote(serverId, itemType, itemId) {
        let api = await ApiRepository.findById(serverId),
            request = api.getRequest(`1.0/${itemType}/show`).setData({id: itemId}),
            response;

        request._offlineBypass = true;
        response = await request.send();

        return response.getData();
    }
}
```

Uwaga: `_resolve` zwraca `{resolved}` z resolvera, a `execute` musi odpowiedzieć `{success, resolved}` — znormalizuj to w `execute`:

```js
    async execute(message, reply) {
        let result = await this._resolve(message.getPayload());

        reply.setType('offline.conflicts.resolved').setPayload({success: result.success !== false, resolved: result.resolved === true});
    }
```

`ControllerManager` — po `offline.sync` dopisz dwie rejestracje w tym samym stylu:

```js
        MessageService.listen(
            'offline.conflicts.list',
            async (message, reply) => {
                let module = await import(/* webpackChunkName: "OfflineConflictsList" */ '@js/Controller/Offline/Conflicts/List');
                await this._executeController(module, message, reply);
            }
        );
        MessageService.listen(
            'offline.conflicts.resolve',
            async (message, reply) => {
                let module = await import(/* webpackChunkName: "OfflineConflictsResolve" */ '@js/Controller/Offline/Conflicts/Resolve');
                await this._executeController(module, message, reply);
            }
        );
```

- [ ] **Step 4: Uruchom — musi przejść**

Run: `npx vitest run && npm run build:chrome 2>&1 | tail -5`
Expected: wszystkie testy PASS, build bez błędów.

- [ ] **Step 5: Commit**

```bash
git add src/js/Controller/Offline src/js/Manager/ControllerManager.js tests/offline/conflicts-controller.test.js
git commit -m "feat(offline): expose conflict list and resolution over messaging"
```

---

### Task 3: Zakładka „Offline” w opcjach

**Files:**
- Create: `src/vue/Components/Options/Offline.vue`
- Modify: `src/vue/App/Options.vue` (import, rejestracja, slot w `<tabs>`, wpis w `tabs()`)
- Modify: `src/platform/generic/_locales/en/messages.json` (7 nowych kluczy)

**Interfaces:**
- Consumes: `MessageService.send({type: 'offline.conflicts.list'})` → `{conflicts}`, `MessageService.send({type: 'offline.conflicts.resolve', payload: {...}})`, `Translate` component (`@vue/Components/Translate`).

- [ ] **Step 1: Klucze i18n**

W `src/platform/generic/_locales/en/messages.json` dopisz (zachowaj format pliku i kolejność alfabetyczną, jeśli taka jest):

```json
"SettingsTabOffline": {"message": "Offline", "description": "Options tab for offline conflicts"},
"OfflineConflictsEmpty": {"message": "Nothing to resolve. Changes made offline appear here when they cannot be sent."},
"OfflineConflictsHint": {"message": "Local change", "description": "Label above the conflicting operation"},
"OfflineConflictKeepLocal": {"message": "Keep local"},
"OfflineConflictKeepServer": {"message": "Keep server"},
"OfflineConflictDuplicate": {"message": "Duplicate"},
"OfflineConflictRetry": {"message": "Retry"},
"OfflineConflictDiscard": {"message": "Discard"},
"OfflineConflictDeadHint": {"message": "This change was rejected by the server and will not be retried automatically."}
```

- [ ] **Step 2: Komponent**

`src/vue/Components/Options/Offline.vue`:

```vue
<template>
    <div class="offline-conflicts">
        <p v-if="conflicts.length === 0" class="empty"><translate source="OfflineConflictsEmpty"/></p>

        <div class="conflict" v-for="conflict in conflicts" :key="key(conflict)">
            <div class="info">
                <span class="label">{{ conflict.label }}</span>
                <span class="meta">{{ conflict.serverLabel }} · {{ conflict.itemType }} · {{ conflict.operation }}</span>
                <span class="dead" v-if="conflict.dead"><translate source="OfflineConflictDeadHint"/></span>
            </div>

            <div class="actions">
                <template v-if="conflict.dead">
                    <button @click="apply(conflict, 'retry')"><translate source="OfflineConflictRetry"/></button>
                    <button class="danger" @click="apply(conflict, 'discard')"><translate source="OfflineConflictDiscard"/></button>
                </template>
                <template v-else>
                    <button @click="apply(conflict, 'keep-local')"><translate source="OfflineConflictKeepLocal"/></button>
                    <button @click="apply(conflict, 'keep-server')"><translate source="OfflineConflictKeepServer"/></button>
                    <button @click="apply(conflict, 'duplicate')"><translate source="OfflineConflictDuplicate"/></button>
                </template>
            </div>
        </div>
    </div>
</template>

<script>
    import MessageService from '@js/Services/MessageService';
    import Translate from '@vue/Components/Translate';

    export default {
        components: {Translate},
        data() {
            return {conflicts: []};
        },
        mounted() {
            this.refresh();
        },
        methods: {
            key(conflict) {
                return `${conflict.serverId}/${conflict.itemType}/${conflict.itemId}`;
            },
            async refresh() {
                try {
                    let message = await MessageService.send({type: 'offline.conflicts.list'});
                    this.conflicts = message.getPayload().conflicts ?? [];
                } catch(e) {
                    console.error(e);
                }
            },
            async apply(conflict, action) {
                try {
                    await MessageService.send({
                        type   : 'offline.conflicts.resolve',
                        payload: {
                            serverId: conflict.serverId,
                            itemType: conflict.itemType,
                            itemId  : conflict.itemId,
                            action
                        }
                    });
                } catch(e) {
                    console.error(e);
                }

                await this.refresh();
            }
        }
    };
</script>

<style lang="scss">
    .offline-conflicts {
        .empty {
            color : var(--element-hover-fg-color, #888);
        }

        .conflict {
            display         : flex;
            justify-content : space-between;
            align-items    : center;
            gap            : 12px;
            padding        : 8px 0;
            border-bottom   : 1px solid var(--element-hover-bg-color, #ddd);
        }

        .info {
            display        : flex;
            flex-direction : column;
        }

        .label {
            font-weight : bold;
        }

        .meta,
        .dead {
            font-size : 12px;
            color     : var(--element-hover-fg-color, #888);
        }

        .actions button {
            margin-left : 4px;

            &.danger {
                color : #b00;
            }
        }
    }
</style>
```

- [ ] **Step 3: Podłącz zakładkę**

W `src/vue/App/Options.vue`: dodaj `import Offline from '@vue/Components/Options/Offline';`, wpis `Offline` w `components`, slot `<offline slot="offline"/>` w `<tabs>` (przed `</tabs>`) oraz pozycję w `tabs()`:

```js
                    offline: {
                        icon : 'cloud-download-alt',
                        label: 'SettingsTabOffline'
                    },
```

(jeśli wybrana ikona nie istnieje w bundlowanym `@fortawesome/fontawesome-free`, użyj istniejącej, np. `'sync'`).

- [ ] **Step 4: Build i testy**

Run: `npx vitest run && npm run build:chrome 2>&1 | tail -5`
Expected: testy PASS, build bez błędów, w `build/_locales/en/messages.json` nowe klucze.

- [ ] **Step 5: Commit**

```bash
git add src/vue/Components/Options/Offline.vue src/vue/App/Options.vue src/platform/generic/_locales/en/messages.json
git commit -m "feat(offline): add conflicts tab to the options page"
```

---

## Weryfikacja ręczna (po Task 3)

1. `npm run build:chrome`, przeładuj rozszerzenie w `chrome://extensions`.
2. Opcje → zakładka **Offline** → „Nothing to resolve.” (pusto).
3. Utwórz konflikt: offline edytuj wpis, potem zmień go z innej przeglądarki, wróć online i poczekaj na replay, który dostanie 409 — lub prościej, wywołaj w konsoli service workera `ConflictResolver` z fałszywym konfliktem. Wpis pojawia się w zakładce.
4. Kliknij *Keep local* → wpis znika, w kolejce jest nowa mutacja (`pendingCount` rośnie).
5. Dead-letter: wpis z `dead: true` pokazuje *Retry* i *Discard*; *Retry* zeruje `attempts`, *Discard* usuwa mutację, konflikt i lokalny wpis z cache.
