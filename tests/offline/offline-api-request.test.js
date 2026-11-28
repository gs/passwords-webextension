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
