import {describe, it, expect, beforeEach, vi} from 'vitest';

vi.mock('@js/Repositories/ApiRepository', () => ({default: {findById: vi.fn(), findAll: vi.fn()}}));

let ApiRepository, created;

beforeEach(async () => {
    vi.resetModules();
    ApiRepository = (await import('@js/Repositories/ApiRepository')).default;
    ApiRepository.findById.mockReset();
    ApiRepository.findAll.mockReset();
    created = [];
});

// The queue sends through the client it resolves from the server id, so the fake client records which
// server was contacted and the request it built.
function clientFor(serverId) {
    return {
        getRequest: (path) => {
            let request = {
                path,
                method: 'GET',
                body  : null,
                setMethod(method) { request.method = method; return request; },
                setData(body) { request.body = body; return request; },
                send  : async () => {
                    created.push({serverId, request});

                    return {getData: () => ({id: 'real', revision: 1})};
                }
            };

            return request;
        }
    };
}

async function dependencies() {
    return (await import('@js/Offline/OfflineDependencies')).default.create();
}

describe('OfflineDependencies', () => {
    it('replays a record through the server it was queued for', async () => {
        ApiRepository.findById.mockImplementation(async (serverId) => clientFor(serverId));

        let deps = await dependencies();
        await deps.queue.enqueue({serverId: 's2', path: '1.0/password/create', method: 'POST', body: {label: 'a'}});

        await deps.queue.replay('s2');

        expect(ApiRepository.findById).toHaveBeenCalledWith('s2');
        expect(ApiRepository.findAll).not.toHaveBeenCalled();
        expect(created.map((entry) => entry.serverId)).toEqual(['s2']);
        expect(created[0].request.body).toEqual({label: 'a'});
    });

    it('flags the replay request as a bypass so it is not queued again', async () => {
        ApiRepository.findById.mockImplementation(async (serverId) => clientFor(serverId));

        let deps = await dependencies();
        await deps.queue.enqueue({serverId: 's1', path: '1.0/password/update', method: 'PATCH', body: {id: 'p1'}});

        await deps.queue.replay('s1');

        expect(created[0].request._offlineBypass).toBe(true);
    });

    it('binds a cached conflict resolver to the server it fetches from', async () => {
        ApiRepository.findById.mockImplementation(async (serverId) => clientFor(serverId));

        let deps = await dependencies(),
            resolver = deps.resolverFor('s3');

        await deps.store.put('conflicts', {
            key       : 's3/password/real',
            serverId  : 's3',
            itemType  : 'password',
            itemId    : 'real',
            path      : '1.0/password/update',
            method    : 'PATCH',
            local     : {label: 'local'},
            dead      : false,
            detectedAt: 1
        });

        expect(deps.resolverFor('s3')).toBe(resolver);

        expect(await resolver.resolve('s3', 'password', 'real', 'keep-server')).toEqual({resolved: true});

        expect(ApiRepository.findById).toHaveBeenCalledWith('s3');
        expect(created[0].request.path).toBe('1.0/password/show');
        expect(created[0].request.body).toEqual({id: 'real'});
        expect(created[0].request._offlineBypass).toBe(true);
    });
});
