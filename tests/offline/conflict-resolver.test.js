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
        path: '1.0/password/update', method: 'PATCH',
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

    it('re-queues the original delete for keep-local without dropping the cached content', async () => {
        await cache.putItems('password', 's1', [{id: 'p1', label: 'local', password: 'secret', revision: 1}], 'conflict');
        await store.put('conflicts', {
            key: 's1/password/p1', serverId: 's1', itemType: 'password', itemId: 'p1',
            path: '1.0/password/delete', method: 'DELETE',
            local: {id: 'p1', revision: 1}, remote: null, detectedAt: 1000
        });

        let result = await resolver.resolve('s1', 'password', 'p1', 'keep-local');

        expect(result.resolved).toBe(true);
        let mutations = await store.getAllByServer('mutations', 's1');
        expect(mutations.length).toBe(1);
        expect(mutations[0].path).toBe('1.0/password/delete');
        expect(mutations[0].method).toBe('DELETE');
        expect(mutations[0].body).toEqual({id: 'p1', revision: 5});

        let record = await cache.getRecord('password', 's1', 'p1');
        expect(record.localState).toBe('pending');
        expect(record.data.label).toBe('local');
        expect(record.data.password).toBe('secret');
    });

    it('refuses to duplicate a delete conflict and keeps the conflict', async () => {
        await store.put('conflicts', {
            key: 's1/password/p1', serverId: 's1', itemType: 'password', itemId: 'p1',
            path: '1.0/password/delete', method: 'DELETE',
            local: {id: 'p1', revision: 1}, remote: null, detectedAt: 1000
        });

        await expect(resolver.resolve('s1', 'password', 'p1', 'duplicate')).rejects.toThrow(/delete\/restore/);

        expect((await store.getAllByServer('conflicts', 's1')).length).toBe(1);
        expect((await store.getAllByServer('mutations', 's1')).length).toBe(0);
    });

    it('keeps the conflict when the remote lookup returns nothing', async () => {
        fetchRemote.mockResolvedValue(null);

        for(let policy of ['keep-local', 'keep-server', 'duplicate']) {
            expect(await resolver.resolve('s1', 'password', 'p1', policy)).toEqual({resolved: false});
        }

        expect((await store.getAllByServer('conflicts', 's1')).length).toBe(1);
        expect((await store.getAllByServer('mutations', 's1')).length).toBe(0);

        let record = await cache.getRecord('password', 's1', 'p1');
        expect(record.localState).toBe('conflict');
        expect(record.data.label).toBe('local');
    });

    it('keeps the conflict when the remote item has a different id', async () => {
        fetchRemote.mockResolvedValue({id: 'other', label: 'server', revision: 5});

        let result = await resolver.resolve('s1', 'password', 'p1', 'keep-server');

        expect(result).toEqual({resolved: false});
        expect((await store.getAllByServer('conflicts', 's1')).length).toBe(1);

        let record = await cache.getRecord('password', 's1', 'p1');
        expect(record.localState).toBe('conflict');
        expect(record.data.label).toBe('local');
    });

    it('runs only one of two concurrent resolutions for the same item', async () => {
        let [first, second] = await Promise.all([
            resolver.resolve('s1', 'password', 'p1', 'keep-local'),
            resolver.resolve('s1', 'password', 'p1', 'keep-local')
        ]);

        expect([first.resolved, second.resolved]).toEqual([true, false]);
        expect((await store.getAllByServer('mutations', 's1')).length).toBe(1);
    });

    it('tags the queued mutation with a numeric sequence', async () => {
        await resolver.resolve('s1', 'password', 'p1', 'keep-local');

        let [mutation] = await store.getAllByServer('mutations', 's1');

        expect(typeof mutation.sequence).toBe('number');
    });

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

    it('discards only the dead write and keeps the newer pending change', async () => {
        await store.put('mutations', {
            key: 'm1', serverId: 's1', path: '1.0/password/update', method: 'PATCH',
            body: {id: 'p1', label: 'dead'}, attempts: 5, state: 'dead', createdAt: 1
        });
        await store.put('mutations', {
            key: 'm2', serverId: 's1', path: '1.0/password/update', method: 'PATCH',
            body: {id: 'p1', label: 'newer'}, attempts: 0, state: 'pending', createdAt: 2
        });

        expect(await resolver.discard('s1', 'password', 'p1')).toEqual({resolved: true});

        let mutations = await store.getAllByServer('mutations', 's1');
        expect(mutations.map((record) => record.key)).toEqual(['m2']);
        expect(mutations[0].state).toBe('pending');

        let record = await cache.getRecord('password', 's1', 'p1');
        expect(record.localState).toBe('pending');
        expect(record.data.label).toBe('local');
        expect((await store.getAllByServer('conflicts', 's1')).length).toBe(0);
    });

    it('retries a dead-lettered write queued under the local id of a mapped item', async () => {
        // The conflict is keyed by the server id while the queued create still carries the temporary local id.
        await cache.setIdMap('s1', {L: 'p1'});
        await store.put('mutations', {
            key: 'm1', serverId: 's1', path: '1.0/password/create', method: 'POST',
            body: {id: 'L', label: 'local'}, attempts: 5, state: 'dead', createdAt: 1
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

    it('retries a dead-lettered write once when called twice concurrently', async () => {
        await store.put('mutations', {
            key: 'm1', serverId: 's1', path: '1.0/password/update', method: 'PATCH',
            body: {id: 'p1', label: 'local'}, attempts: 5, state: 'dead', createdAt: 1
        });
        await store.put('conflicts', {
            key: 's1/password/p1', serverId: 's1', itemType: 'password', itemId: 'p1',
            local: {id: 'p1', label: 'local'}, remote: null, dead: true, detectedAt: 1
        });

        let put = vi.spyOn(store, 'put');
        let [first, second] = await Promise.all([
            resolver.retry('s1', 'password', 'p1'),
            resolver.retry('s1', 'password', 'p1')
        ]);

        expect([first, second]).toEqual([{resolved: true}, {resolved: false}]);
        expect(put.mock.calls.filter(([name]) => name === 'mutations').length).toBe(1);

        let [mutation] = await store.getAllByServer('mutations', 's1');
        expect(mutation.state).toBe('pending');
        expect(mutation.attempts).toBe(0);
    });

    it('runs only one of retry and discard for the same item', async () => {
        await store.put('mutations', {
            key: 'm1', serverId: 's1', path: '1.0/password/update', method: 'PATCH',
            body: {id: 'p1', label: 'local'}, attempts: 5, state: 'dead', createdAt: 1
        });
        await store.put('conflicts', {
            key: 's1/password/p1', serverId: 's1', itemType: 'password', itemId: 'p1',
            local: {id: 'p1', label: 'local'}, remote: null, dead: true, detectedAt: 1
        });

        let retried = resolver.retry('s1', 'password', 'p1'),
            discarded = resolver.discard('s1', 'password', 'p1');

        expect(await Promise.all([retried, discarded])).toEqual([{resolved: true}, {resolved: false}]);

        // Discard never got the key, so the mutation keeps the state retry left it in.
        let mutations = await store.getAllByServer('mutations', 's1');
        expect(mutations.length).toBe(1);
        expect(mutations[0].state).toBe('pending');
        expect((await store.getAllByServer('conflicts', 's1')).length).toBe(0);
    });

    it('returns resolved false for actions on unknown entries', async () => {
        expect(await resolver.retry('s1', 'password', 'nope')).toEqual({resolved: false});
        expect(await resolver.discard('s1', 'password', 'nope')).toEqual({resolved: false});
    });
});
