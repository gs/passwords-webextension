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
