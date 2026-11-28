import {describe, it, expect, beforeEach, vi} from 'vitest';
import {synthesize} from '@js/Offline/OfflineWriteSynthesizer';

let deps, records, queue;

beforeEach(() => {
    records = new Map();
    queue = {enqueue: vi.fn(async (m) => ({id: m.body.id ?? 'generated', revision: 1}))};
    deps = {
        queue,
        cache: {
            putItems  : vi.fn(async (type, sid, items, state = 'synced') => {
                for(let item of items) {
                    records.set(`${sid}/${type}/${item.id}`, {
                        key       : `${sid}/${item.id}`,
                        serverId  : sid,
                        localState: state,
                        cachedAt  : 0,
                        revision  : item.revision ?? null,
                        edited    : item.edited ?? null,
                        data      : item
                    });
                }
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

        let record = records.get(`s1/password/${data.id}`);
        expect(record.localState).toBe('pending');
        expect(record.data.label).toBe('x');
        expect(queue.enqueue).toHaveBeenCalledWith(
            expect.objectContaining({
                serverId: 's1',
                path    : '1.0/password/create',
                method  : 'POST',
                body    : {label: 'x', cseType: 'CSEv1r1', id: data.id}
            })
        );
    });

    it('queues before caching so a rejected mutation leaves no pending record', async () => {
        queue.enqueue.mockRejectedValue(new Error('quota'));

        await expect(synthesize(
            {serverId: 's1', path: '1.0/password/create', method: 'POST', body: {label: 'x'}},
            deps
        )).rejects.toThrow('quota');

        expect(deps.cache.putItems).not.toHaveBeenCalled();
    });
});

describe('synthesize update', () => {
    it('bumps revision and keeps cached payload', async () => {
        records.set('s1/password/p1', {
            key       : 's1/p1',
            serverId  : 's1',
            localState: 'synced',
            cachedAt  : 0,
            revision  : 2,
            data      : {id: 'p1', label: 'old', cseKey: 'cipher', revision: 2}
        });

        let data = await synthesize(
            {serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1', label: 'new', revision: 2}},
            deps
        );

        expect(data.revision).toBe(3);

        let record = records.get('s1/password/p1');
        expect(record.data.label).toBe('new');
        expect(record.data.cseKey).toBe('cipher');
        expect(record.localState).toBe('pending');
    });

    it('drops undefined body keys so cached ciphertext is not overwritten', async () => {
        records.set('s1/password/p1', {
            key       : 's1/p1',
            serverId  : 's1',
            localState: 'synced',
            cachedAt  : 0,
            revision  : 2,
            data      : {id: 'p1', label: 'old', cseKey: 'cipher', revision: 2}
        });

        await synthesize(
            {
                serverId: 's1',
                path    : '1.0/password/update',
                method  : 'PATCH',
                body    : {id: 'p1', label: 'new', cseKey: undefined, revision: 2}
            },
            deps
        );

        expect(records.get('s1/password/p1').data.cseKey).toBe('cipher');
    });

    it('uses the client revision and warns when the record is missing', async () => {
        let warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        let data = await synthesize(
            {serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p9', label: 'x', revision: 5}},
            deps
        );

        expect(data.revision).toBe(6);
        expect(warn).toHaveBeenCalledWith('Offline write without cached record', '1.0/password/update', 'p9');
        warn.mockRestore();
    });

    it('queues before caching so a rejected mutation leaves no pending record', async () => {
        records.set('s1/password/p1', {
            key       : 's1/p1',
            serverId  : 's1',
            localState: 'synced',
            cachedAt  : 0,
            revision  : 2,
            data      : {id: 'p1', label: 'old', revision: 2}
        });
        queue.enqueue.mockRejectedValue(new Error('quota'));

        await expect(synthesize(
            {serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1', label: 'new', revision: 2}},
            deps
        )).rejects.toThrow('quota');

        expect(records.get('s1/password/p1').localState).toBe('synced');
        expect(records.get('s1/password/p1').data.label).toBe('old');
    });
});

describe('synthesize delete', () => {
    it('marks item trashed and returns new revision', async () => {
        records.set('s1/folder/f1', {
            key       : 's1/f1',
            serverId  : 's1',
            localState: 'synced',
            cachedAt  : 0,
            revision  : 1,
            data      : {id: 'f1', revision: 1}
        });

        let data = await synthesize({serverId: 's1', path: '1.0/folder/delete', method: 'DELETE', body: {id: 'f1', revision: 1}}, deps);

        expect(data.revision).toBe(2);
        expect(records.get('s1/folder/f1').data.trashed).toBe(true);
    });

    it('queues the revision the client sent when the cache lags behind', async () => {
        records.set('s1/password/p1', {
            key       : 's1/p1',
            serverId  : 's1',
            localState: 'synced',
            cachedAt  : 0,
            revision  : 1,
            data      : {id: 'p1', revision: 1}
        });

        await synthesize({serverId: 's1', path: '1.0/password/delete', method: 'DELETE', body: {id: 'p1', revision: 2}}, deps);

        expect(queue.enqueue.mock.calls[0][0].body).toEqual({id: 'p1', revision: 2});
    });
});

describe('synthesize restore', () => {
    it('untrashes the item and returns the next revision', async () => {
        records.set('s1/password/p1', {
            key       : 's1/p1',
            serverId  : 's1',
            localState: 'synced',
            cachedAt  : 0,
            revision  : 2,
            data      : {id: 'p1', trashed: true, revision: 2}
        });

        let data = await synthesize({serverId: 's1', path: '1.0/password/restore', method: 'GET', body: {id: 'p1', revision: 2}}, deps);

        expect(data.revision).toBe(3);
        expect(records.get('s1/password/p1').data.trashed).toBe(false);
        expect(queue.enqueue).toHaveBeenCalledWith(
            expect.objectContaining({serverId: 's1', path: '1.0/password/restore', method: 'PATCH'})
        );
    });
});
