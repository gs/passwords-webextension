import {describe, it, expect, beforeEach, vi} from 'vitest';
import CacheStore from '@js/Offline/CacheStore';
import VaultCache from '@js/Offline/VaultCache';
import MutationQueue, {MAX_ATTEMPTS} from '@js/Offline/MutationQueue';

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
        expect(send.mock.calls.map((c) => c[3].label)).toEqual(['a', 'b']);
        expect(await queue.pendingCount('s1')).toBe(0);
    });

    it('sends each record through the server it was queued for', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/create', method: 'POST', body: {label: 'a'}});
        clock = 1001;
        await queue.enqueue({serverId: 's2', path: '1.0/password/create', method: 'POST', body: {label: 'b'}});

        await queue.replay('s2');

        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith('s2', '1.0/password/create', 'POST', expect.objectContaining({label: 'b'}));
    });

    it('stops on network error and keeps the record', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/create', method: 'POST', body: {label: 'a'}});
        send.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });

        let result = await queue.replay('s1');

        expect(result.failed).toBe(1);
        expect(await queue.pendingCount('s1')).toBe(1);
    });

    it('keeps the attempt count of a record whose send never reached the server', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1'}});
        send.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });

        let result = await queue.replay('s1'),
            [record] = await queue.list('s1');

        expect(result.failed).toBe(1);
        expect(record.state).toBe('pending');
        expect(record.attempts).toBe(0);
    });

    it('never dead-letters a record that only fails on the network', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1'}});
        send.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });

        for(let i = 0; i < MAX_ATTEMPTS + 2; i++) await queue.replay('s1');

        let [record] = await queue.list('s1');

        expect(await queue.pendingCount('s1')).toBe(1);
        expect(record.state).toBe('pending');
        expect(record.attempts).toBe(0);
    });

    it('rewrites temp ids using the id map', async () => {
        await cache.setIdMap('s1', {temp: 'real'});
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'temp', label: 'a'}});

        await queue.replay('s1');

        expect(send.mock.calls[0][3].id).toBe('real');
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

    it('records the conflicting operation and method with the conflict', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/delete', method: 'DELETE', body: {id: 'p1', revision: 1}});
        send.mockImplementation(async () => { throw {status: 409, message: 'Conflict'}; });

        await queue.replay('s1');

        let [conflict] = await store.getAllByServer('conflicts', 's1');

        expect(conflict.path).toBe('1.0/password/delete');
        expect(conflict.method).toBe('DELETE');
    });

    it('keeps the cached item and marks it conflicted', async () => {
        await cache.putItems('password', 's1', [{id: 'p1', label: 'local', revision: 1}], 'pending');
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1', revision: 1}});
        send.mockImplementation(async () => { throw {response: {status: 409}}; });

        await queue.replay('s1');

        let record = await cache.getRecord('password', 's1', 'p1');

        expect(record.localState).toBe('conflict');
        expect(record.data.label).toBe('local');
    });

    it('marks the created record synced and maps the temp id to the server id', async () => {
        await cache.putItems('password', 's1', [{id: 'temp', label: 'a', revision: 1}], 'pending');
        await queue.enqueue({serverId: 's1', path: '1.0/password/create', method: 'POST', body: {id: 'temp', label: 'a'}});
        send.mockImplementation(async () => ({id: 'real', revision: 1}));

        await queue.replay('s1');

        expect(await cache.getIdMap('s1')).toEqual({temp: 'real'});
        expect((await cache.getRecord('password', 's1', 'temp')).localState).toBe('synced');
    });

    it('continues past a rejected write and keeps only that record', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {label: 'a'}});
        clock = 1001;
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {label: 'b'}});
        send.mockImplementation(async (serverId, path, method, body) => {
            if(body.label === 'a') throw {status: 400, message: 'Bad request'};

            return {revision: 2};
        });

        let result = await queue.replay('s1');

        expect(result).toMatchObject({sent: 1, failed: 1});
        expect(send.mock.calls.map((c) => c[3].label)).toEqual(['a', 'b']);
        expect(await queue.pendingCount('s1')).toBe(1);
    });

    it('dead-letters a write that keeps failing and does not retry it', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1'}});
        send.mockImplementation(async () => { throw {status: 400, message: 'Bad request'}; });

        for(let i = 0; i < MAX_ATTEMPTS; i++) await queue.replay('s1');

        let [record] = await queue.list('s1');

        expect(record.state).toBe('dead');
        expect(record.attempts).toBe(MAX_ATTEMPTS);

        await queue.replay('s1');

        expect(send).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    });

    it('does not count a dead-lettered write as pending and records it as a conflict', async () => {
        await cache.putItems('password', 's1', [{id: 'p1', label: 'local', revision: 1}], 'pending');
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1', revision: 1}});
        send.mockImplementation(async () => { throw {status: 400, message: 'Bad request'}; });

        for(let i = 0; i < MAX_ATTEMPTS; i++) await queue.replay('s1');

        let [conflict] = await store.getAllByServer('conflicts', 's1');

        expect(await queue.pendingCount('s1')).toBe(0);
        expect(conflict).toMatchObject({
            key     : 's1/password/p1',
            serverId: 's1',
            itemType: 'password',
            itemId  : 'p1',
            local   : {id: 'p1', revision: 1},
            dead    : true
        });
    });

    it('keeps an existing conflict when dead-lettering the same item', async () => {
        await store.put('conflicts', {
            key       : 's1/password/p1',
            serverId  : 's1',
            itemType  : 'password',
            itemId    : 'p1',
            local     : {id: 'p1', label: 'existing'},
            remote    : null,
            detectedAt: 1
        });
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1', revision: 1}});
        send.mockImplementation(async () => { throw {status: 400, message: 'Bad request'}; });

        for(let i = 0; i < MAX_ATTEMPTS; i++) await queue.replay('s1');

        let [conflict] = await store.getAllByServer('conflicts', 's1');

        expect(conflict.local).toEqual({id: 'p1', label: 'existing'});
        expect(conflict.dead).toBeUndefined();
    });

    it('counts the live records next to a dead-lettered one', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1', label: 'a'}});
        clock = 1001;
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p2', label: 'b'}});
        send.mockImplementation(async (serverId, path, method, body) => {
            if(body.label === 'a') throw {status: 400, message: 'Bad request'};

            throw {status: 503, message: 'Service unavailable'};
        });

        for(let i = 0; i < MAX_ATTEMPTS; i++) await queue.replay('s1');

        let records = await queue.list('s1');

        expect(records.map((record) => record.state)).toEqual(['dead', 'pending']);
        expect(await queue.pendingCount('s1')).toBe(1);
    });

    it('keeps the write queued without burning an attempt on a server error', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1'}});
        send.mockImplementation(async () => { throw {status: 503, message: 'Service unavailable'}; });

        let result = await queue.replay('s1');
        let [record] = await queue.list('s1');

        expect(result.failed).toBe(1);
        expect(record.state).toBe('pending');
        expect(record.attempts).toBe(0);
    });

    it('keeps the write queued when the session is unauthorized', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1'}});
        send.mockImplementation(async () => { throw {response: {status: 401, message: 'Unauthorized'}}; });

        let result = await queue.replay('s1');
        let [record] = await queue.list('s1');

        expect(result.failed).toBe(1);
        expect(record.state).toBe('pending');
        expect(record.attempts).toBe(0);
    });

    it('marks the cached item dead when a rejected write reaches the attempt limit', async () => {
        await cache.putItems('password', 's1', [{id: 'p1', label: 'local', revision: 1}], 'pending');
        await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1', revision: 1}});
        send.mockImplementation(async () => { throw {status: 400, message: 'Bad request'}; });

        for(let i = 0; i < MAX_ATTEMPTS; i++) await queue.replay('s1');

        let [record] = await queue.list('s1'),
            cached = await cache.getRecord('password', 's1', 'p1');

        expect(record.state).toBe('dead');
        expect(cached.localState).toBe('dead');
    });

    it('ignores a second replay while one is in flight', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/create', method: 'POST', body: {label: 'a'}});

        let release,
            gate = new Promise((resolve) => { release = resolve; });
        send.mockImplementation(async () => { await gate; return {revision: 2}; });

        let first = queue.replay('s1'),
            second = await queue.replay('s1');

        expect(second).toEqual({sent: 0, failed: 0, conflicts: 0, dead: 0});

        release();
        await first;

        expect(send).toHaveBeenCalledTimes(1);
    });

    it('does not resurrect a sent write when cache bookkeeping fails', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/create', method: 'POST', body: {id: 'temp', label: 'a'}});
        send.mockImplementation(async () => ({id: 'real', revision: 1}));
        vi.spyOn(cache, 'setLocalState').mockRejectedValue(new Error('QuotaExceededError'));
        vi.spyOn(console, 'warn').mockImplementation(() => {});

        let result = await queue.replay('s1');

        expect(result.sent).toBe(1);
        expect(await queue.pendingCount('s1')).toBe(0);
    });

    it('returns the synthetic revision and temp id from enqueue', async () => {
        let enqueued = await queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1', revision: 4}});

        expect(enqueued).toEqual({revision: 4, id: 'p1'});
        expect(await queue.pendingCount('s1')).toBe(1);
    });

    it('drops a record by key', async () => {
        await queue.enqueue({serverId: 's1', path: '1.0/password/create', method: 'POST', body: {label: 'a'}});
        let [record] = await queue.list('s1');

        await queue.dropRecord(record.key);

        expect(await queue.pendingCount('s1')).toBe(0);
    });
});
