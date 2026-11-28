import {describe, it, expect, beforeEach, vi} from 'vitest';
import {classify, handle, wrap} from '@js/Offline/OfflineApiRequest';

const ITEMS = [{id: 'p1', label: 'a', revision: 1}];

let deps, serverId, service, cache, queue;

beforeEach(() => {
    serverId = 's1';
    service = {offline: false, enterOffline: vi.fn(), leaveOffline: vi.fn()};
    cache = {
        items   : new Map(),
        synced  : new Set(),
        putItems: vi.fn(async (type, sid, items) => { cache.items.set(`${sid}/${type}`, items); }),
        getItems: vi.fn(async (type, sid) => cache.items.get(`${sid}/${type}`) ?? []),
        getItem : vi.fn(async (type, sid, id) => (cache.items.get(`${sid}/${type}`) ?? []).find((i) => i.id === id) ?? null),
        getRecord: vi.fn(async () => null),
        touch   : vi.fn(async (sid) => { cache.synced.add(sid); }),
        hasSync : vi.fn(async (sid) => cache.synced.has(sid)),
        prune   : vi.fn(async () => 0)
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
        expect(cache.touch).toHaveBeenCalledWith(serverId);
        expect(await cache.hasSync(serverId)).toBe(true);
        expect(cache.prune).toHaveBeenCalledWith('password', serverId, ['p1']);
    });

    it('does not mark the server as synced from a show response', async () => {
        let send = vi.fn(async () => new Response(JSON.stringify(ITEMS[0]), {
            status: 200, headers: {'content-type': 'application/json'}
        }));

        await handle({serverId, path: '1.0/password/show', body: {id: 'p1'}}, 'u', {}, send, deps);

        expect(cache.putItems).toHaveBeenCalledWith('password', serverId, [ITEMS[0]]);
        expect(cache.touch).not.toHaveBeenCalled();
        expect(await cache.hasSync(serverId)).toBe(false);
    });

    it('marks the server as synced only for a list response', async () => {
        let send = vi.fn(async () => new Response(JSON.stringify(ITEMS), {
            status: 200, headers: {'content-type': 'application/json'}
        }));

        await handle({serverId, path: '1.0/password/find'}, 'u', {}, send, deps);

        expect(cache.touch).not.toHaveBeenCalled();

        await handle({serverId, path: '1.0/password/list'}, 'u', {}, send, deps);

        expect(cache.touch).toHaveBeenCalledWith(serverId);
    });

    it('does not prune on show', async () => {
        let send = vi.fn(async () => new Response(JSON.stringify(ITEMS[0]), {
            status: 200, headers: {'content-type': 'application/json'}
        }));

        await handle({serverId, path: '1.0/password/show', body: {id: 'p1'}}, 'u', {}, send, deps);

        expect(cache.prune).not.toHaveBeenCalled();
    });

    it('returns the response when the cache write fails', async () => {
        let warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        cache.putItems.mockRejectedValue(new Error('QuotaExceededError'));
        cache.prune.mockRejectedValue(new Error('QuotaExceededError'));
        let send = vi.fn(async () => new Response(JSON.stringify(ITEMS), {
            status: 200, headers: {'content-type': 'application/json'}
        }));

        let response = await handle({serverId, path: '1.0/password/list'}, 'u', {}, send, deps);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(ITEMS);
        expect(warn).toHaveBeenCalledWith('Offline cache write failed', expect.any(Error));
        warn.mockRestore();
    });

    it('returns the response when a 200 body is not json', async () => {
        let send = vi.fn(async () => new Response('<html>captive portal</html>', {
            status: 200, headers: {'content-type': 'text/html'}
        }));

        let response = await handle({serverId, path: '1.0/password/list'}, 'u', {}, send, deps);

        expect(response.status).toBe(200);
        expect(await response.text()).toBe('<html>captive portal</html>');
        expect(cache.putItems).not.toHaveBeenCalled();
    });

    it('combines a caller supplied signal with the timeout', async () => {
        let caller = new AbortController(),
            seen   = null,
            send   = vi.fn(async (url, options) => {
                seen = options.signal;
                return new Response(JSON.stringify(ITEMS), {status: 200, headers: {'content-type': 'application/json'}});
            });

        await handle({serverId, path: '1.0/password/list'}, 'u', {signal: caller.signal}, send, deps);

        expect(seen.aborted).toBe(false);
        caller.abort();
        expect(seen.aborted).toBe(true);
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

    it('leaves offline mode after a successful request', async () => {
        let send = vi.fn(async () => {
            // A concurrent request marks the context offline while this one is in flight.
            service.offline = true;

            return new Response(JSON.stringify(ITEMS), {status: 200, headers: {'content-type': 'application/json'}});
        });

        await handle({serverId, path: '1.0/password/list'}, 'u', {}, send, deps);

        expect(service.leaveOffline).toHaveBeenCalledTimes(1);
    });

    it('keeps the online context untouched when no request failed before', async () => {
        let send = vi.fn(async () => new Response(JSON.stringify(ITEMS), {
            status: 200, headers: {'content-type': 'application/json'}
        }));

        await handle({serverId, path: '1.0/password/list'}, 'u', {}, send, deps);

        expect(service.leaveOffline).not.toHaveBeenCalled();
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

    it('serves an empty list when the server was synced but holds no items', async () => {
        service.offline = true;
        cache.hasSync.mockResolvedValue(true);
        let response = await handle({serverId, path: '1.0/tag/list'}, 'u', {}, vi.fn(), deps);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual([]);
    });

    it('serves a read from the cache without probing the network', async () => {
        service.offline = true;
        cache.items.set('s1/password', ITEMS);
        let send = vi.fn();

        let response = await handle({serverId, path: '1.0/password/list'}, 'u', {}, send, deps);

        expect(send).not.toHaveBeenCalled();
        expect(service.leaveOffline).not.toHaveBeenCalled();
        expect(await response.json()).toEqual(ITEMS);
    });

    it('delegates writes to the queue and answers with a synthetic json response', async () => {
        service.offline = true;
        let response = await handle(
            {serverId, path: '1.0/password/create', method: 'POST', body: {label: 'x'}}, 'u', {}, vi.fn(), deps
        );

        expect(queue.enqueue).toHaveBeenCalled();
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('application/json');

        let data = await response.json();
        expect(data.id).toMatch(/^[0-9a-f-]{36}$/);
        expect(data.revision).toBe(1);
    });

    it('queues create as POST and delete as DELETE', async () => {
        service.offline = true;
        await handle({serverId, path: '1.0/password/create', method: 'GET', body: {label: 'x'}}, 'u', {}, vi.fn(), deps);
        await handle({serverId, path: '1.0/password/delete', method: 'DELETE', body: {id: 'p1'}}, 'u', {}, vi.fn(), deps);

        expect(queue.enqueue.mock.calls[0][0].method).toBe('POST');
        expect(queue.enqueue.mock.calls[1][0].method).toBe('DELETE');
    });
});

describe('handle ignored endpoints', () => {
    it('probes the network while offline and clears the flag', async () => {
        service.offline = true;
        let send = vi.fn(async () => new Response(JSON.stringify({}), {
            status: 200, headers: {'content-type': 'application/json'}
        }));

        let response = await handle({serverId, path: '1.0/session/keepalive'}, 'u', {}, send, deps);

        expect(send).toHaveBeenCalledTimes(1);
        expect(service.leaveOffline).toHaveBeenCalledTimes(1);
        expect(response.status).toBe(200);
    });

    it('keeps the offline flag when the probe fails and lets the error propagate', async () => {
        service.offline = true;
        let send = vi.fn(async () => { throw new TypeError('Failed to fetch'); });

        await expect(handle({serverId, path: '1.0/session/keepalive'}, 'u', {}, send, deps))
            .rejects.toThrow('Failed to fetch');

        expect(service.enterOffline).not.toHaveBeenCalled();
        expect(service.leaveOffline).not.toHaveBeenCalled();
    });
});

describe('wrap', () => {
    function fakeRequest(execute) {
        let request = {
            _api     : {getServer: () => ({getId: () => 's1'})},
            setPath  : (path) => { request._path = path; return request; },
            setMethod: (method) => { request._method = method; return request; },
            setData  : (data) => { request._data = data; return request; },
            _executeRequest: execute
        };

        return request;
    }

    it('sends a bypassed request through the transport while offline', async () => {
        service.offline = true;
        let send = vi.fn(async () => new Response(JSON.stringify(ITEMS), {
                status: 200, headers: {'content-type': 'application/json'}
            })),
            request = wrap(fakeRequest(send), deps);

        request.setPath('1.0/password/create').setMethod('POST').setData({label: 'x'});
        request._offlineBypass = true;

        let response = await request._executeRequest('u', {});

        expect(send).toHaveBeenCalledTimes(1);
        expect(queue.enqueue).not.toHaveBeenCalled();
        expect(await response.json()).toEqual(ITEMS);
    });

    it('queues the same request when it is not flagged as bypass', async () => {
        service.offline = true;
        let send    = vi.fn(),
            request = wrap(fakeRequest(send), deps);

        request.setPath('1.0/password/create').setMethod('POST').setData({label: 'x'});
        await request._executeRequest('u', {});

        expect(send).not.toHaveBeenCalled();
        expect(queue.enqueue).toHaveBeenCalledTimes(1);
    });
});
