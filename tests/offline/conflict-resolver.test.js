import {describe, it, expect, beforeEach, vi} from 'vitest';
import CacheStore from '@js/Offline/CacheStore';
import VaultCache from '@js/Offline/VaultCache';
import ConflictResolver from '@js/Offline/ConflictResolver';

let store, cache, resolver, fetchRemote, remote;

beforeEach(async () => {
    store = new CacheStore('test-conflicts');
    await store.open();
    for(let name of CacheStore.STORES) await store.clear(name);

    cache = new VaultCache(store, () => 1000);
    remote = {getData: () => ({id: 'p1', label: 'server', revision: 5})};
    fetchRemote = vi.fn(async () => remote.getData());
    resolver = new ConflictResolver({store, cache, fetchRemote});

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

        let record = await cache.getRecord('password', 's1', 'p1');
        expect(record.localState).toBe('pending');
        expect(record.data.label).toBe('local');
    });

    it('keep-server overwrites local cache with the remote version', async () => {
        await resolver.resolve('s1', 'password', 'p1', 'keep-server');

        let item = await cache.getItem('password', 's1', 'p1');
        expect(item.label).toBe('server');

        // getItem/toApiData strips the cache metadata, so the state is read from the raw record.
        let record = await cache.getRecord('password', 's1', 'p1');
        expect(record.localState).toBe('synced');
        expect((await store.getAllByServer('conflicts', 's1')).length).toBe(0);
    });

    it('duplicate creates a new item and deletes the conflict', async () => {
        await resolver.resolve('s1', 'password', 'p1', 'duplicate');

        expect((await cache.getItems('password', 's1')).length).toBe(2);

        // Only one copy may be queued for upload; the server version of the original must stay synced.
        let records = await store.getAllByServer('passwords', 's1');
        expect(records.filter((r) => r.localState === 'pending').length).toBe(1);
        expect((await store.getAllByServer('conflicts', 's1')).length).toBe(0);

        let mutations = await store.getAllByServer('mutations', 's1');
        expect(mutations[0].method).toBe('POST');
        expect(mutations[0].path).toBe('1.0/password/create');
        expect(mutations[0].body.id).not.toBe('p1');

        let record = await cache.getRecord('password', 's1', 'p1');
        expect(record.localState).toBe('synced');
        expect(record.data.label).toBe('server');
    });

    it('reports unresolved without a recorded conflict', async () => {
        let result = await resolver.resolve('s1', 'password', 'p2', 'keep-server');

        expect(result.resolved).toBe(false);
        expect(fetchRemote).not.toHaveBeenCalled();
        expect((await store.getAllByServer('mutations', 's1')).length).toBe(0);
    });

    it('rejects an unknown policy and keeps the conflict', async () => {
        await expect(resolver.resolve('s1', 'password', 'p1', 'merge')).rejects.toThrow(/policy/i);

        expect((await store.getAllByServer('conflicts', 's1')).length).toBe(1);
    });
});
