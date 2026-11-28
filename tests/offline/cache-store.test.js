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

    it('rejects with the real error on async request failures', async () => {
        await store._run('meta', 'readwrite', (objectStore) => objectStore.add({key: 'dup'}));

        await expect(
            store._run('meta', 'readwrite', (objectStore) => objectStore.add({key: 'dup'}))
        ).rejects.toMatchObject({name: 'ConstraintError'});
    });

    it('rejects instead of hanging when the open request is blocked', async () => {
        let request      = {},
            blockedStore = new CacheStore('test-blocked', {open: () => request}),
            pending      = blockedStore.open();

        request.onblocked();

        await expect(pending).rejects.toThrow('IndexedDB open blocked');
    });
});
