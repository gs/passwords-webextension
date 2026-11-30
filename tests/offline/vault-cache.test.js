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

    it('keeps pending state when a sync rewrites the same item', async () => {
        await cache.putItems('password', 's1', [{id: 'p1', label: 'local'}], 'pending');
        await cache.putItems('password', 's1', [{id: 'p1', label: 'server'}]);

        let record = await cache.getRecord('password', 's1', 'p1');
        expect(record.localState).toBe('pending');
        expect(record.data.label).toBe('server');
    });

    it('still marks untouched items as synced', async () => {
        await cache.putItems('password', 's1', [{id: 'p2', label: 'x'}]);

        expect((await cache.getRecord('password', 's1', 'p2')).localState).toBe('synced');
    });

    it('treats a missing record as not stale', () => {
        expect(cache.isStale(null)).toBe(false);
    });

    it('reports sync state per server', async () => {
        expect(await cache.hasSync('s1')).toBe(false);

        await cache.touch('s1');

        expect(await cache.hasSync('s1')).toBe(true);
        expect(await cache.hasSync('s2')).toBe(false);
    });

    it('does not mark the server as synced from item writes', async () => {
        await cache.putItems('password', 's1', [{id: 'local', label: 'x'}], 'pending');

        expect(await cache.hasSync('s1')).toBe(false);

        await cache.putItems('password', 's1', [{id: 'p1', label: 'y'}]);

        expect(await cache.hasSync('s1')).toBe(false);

        await cache.touch('s1');

        expect(await cache.hasSync('s1')).toBe(true);
    });

    it('prunes synced records the server no longer has', async () => {
        await cache.putItems('password', 's1', [{id: 'p1'}, {id: 'p2'}]);

        let removed = await cache.prune('password', 's1', ['p1']);

        expect(removed).toBe(1);
        expect((await cache.getItems('password', 's1')).map((i) => i.id)).toEqual(['p1']);
    });

    it('keeps pending records when pruning', async () => {
        await cache.putItems('password', 's1', [{id: 'local'}], 'pending');
        await cache.putItems('password', 's1', [{id: 'p2'}]);

        expect(await cache.prune('password', 's1', ['p2'])).toBe(0);
        expect(await cache.getRecord('password', 's1', 'local')).not.toBe(null);
    });

    it('removes a single cached item', async () => {
        await cache.putItems('password', 's1', [{id: 'p1'}, {id: 'p2'}]);

        expect(await cache.removeItem('password', 's1', 'p1')).toBe(true);
        expect(await cache.getItem('password', 's1', 'p1')).toBe(null);
        expect(await cache.getItem('password', 's1', 'p2')).not.toBe(null);
        expect(await cache.removeItem('password', 's1', 'p1')).toBe(false);
    });
});
