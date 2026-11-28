import {describe, it, expect, beforeEach, vi} from 'vitest';

// Counts every constructed client: ApiRepository overwrites the map entry of a server, so a duplicated
// client is only visible in the constructor.
vi.mock('passwords-client', () => {
    class FakeClient {
        static created = [];

        constructor(server) {
            FakeClient.created.push(server.getId());
            this._server = server;
        }

        getServer() { return this._server; }
    }

    return {default: FakeClient};
});

vi.mock('@js/Repositories/ServerRepository', () => ({default: {findAll: vi.fn()}}));
vi.mock('@js/Services/SystemService', () => ({
    default: {getUserAgent: async () => 'test-agent', getBrowserApi: () => ({storage: {}})}
}));

let FakeClient, ServerRepository, OfflineDependencies, repository;

beforeEach(async () => {
    vi.resetModules();

    FakeClient = (await import('passwords-client')).default;
    FakeClient.created = [];

    ServerRepository = (await import('@js/Repositories/ServerRepository')).default;
    ServerRepository.findAll.mockReturnValue([{getId: () => 's1'}, {getId: () => 's2'}]);

    OfflineDependencies = (await import('@js/Offline/OfflineDependencies')).default;
    vi.spyOn(OfflineDependencies, 'create').mockImplementation(async () => {
        // Suspending here is what used to let a concurrent load create the same clients twice.
        await Promise.resolve();

        return null;
    });

    repository = (await import('@js/Repositories/ApiRepository')).default;
    repository._api = {};
});

describe('ApiRepository offline wiring', () => {
    it('creates one client per server for concurrent loads', async () => {
        await Promise.all([repository.findAll(), repository.findById('s2')]);

        expect(FakeClient.created.sort()).toEqual(['s1', 's2']);
        expect(OfflineDependencies.create).toHaveBeenCalledTimes(2);
    });

    it('resolves the client of a single server by id', async () => {
        let client = await repository.findById('s2');

        expect(client.getServer().getId()).toBe('s2');
    });
});
