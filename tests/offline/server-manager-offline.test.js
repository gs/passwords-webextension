import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';

// The authorisation path is background code with no UI: the only seams worth faking are the cache, the
// api repository and the settings backend, so the real queue, the real item model and the real offline
// service take part in the test.
const dependencies = vi.hoisted(() => {
    // ServerManager pulls in the storage singleton, which subscribes to browser storage on construction.
    globalThis.browser = {
        runtime : {onMessage: {addListener() {}}, sendMessage: async () => {}},
        storage : {onChanged: {addListener() {}}, local: {}, sync: {}, session: {}}
    };

    return {cache: {getKeychain: vi.fn(), purgeServer: vi.fn()}};
});

vi.mock('@js/Offline/OfflineDependencies', () => ({default: {create: async () => ({cache: dependencies.cache})}}));
vi.mock('@js/Repositories/ApiRepository', () => ({default: {findById: vi.fn(), delete: vi.fn()}}));
vi.mock('@js/Repositories/ServerRepository', () => ({default: {delete: vi.fn()}}));
vi.mock('@js/Services/SettingsService', () => ({default: {get: vi.fn()}}));

import ServerManager from '@js/Manager/ServerManager';
import OfflineService from '@js/Offline/OfflineService';
import {OfflineSession} from '@js/Offline/OfflineSession';
import AuthorisationItem from '@js/Models/Queue/AuthorisationItem';
import ApiRepository from '@js/Repositories/ApiRepository';
import SettingsService from '@js/Services/SettingsService';
import {subscribe, unsubscribe} from '@js/Event/Events';

const SERVER_ID = 's1';
const SERVER = {
    STATUS_AUTHORIZED: 'authorized',
    getId            : () => SERVER_ID,
    getLabel         : () => 'Server',
    setStatus        : vi.fn()
};

function makeApi({authorized = false} = {}) {
    return {
        isAuthorized: () => authorized,
        getServer   : () => ({getId: () => SERVER_ID})
    };
}

function collectEvents(name) {
    let events = [],
        listener = (data) => { events.push(data); };

    subscribe(name, listener);

    return {events, stop: () => unsubscribe(name, listener)};
}

let queue;

beforeEach(async () => {
    vi.clearAllMocks();
    dependencies.cache.getKeychain.mockResolvedValue('cipher');
    dependencies.cache.purgeServer.mockResolvedValue();

    queue = {
        push    : vi.fn(async (item) => item),
        hasItems: () => false,
        getItems: () => []
    };
    ServerManager._authQueue = queue;
    ServerManager._servers = {};
    ServerManager.isAuthorized.set(true);

    OfflineService.leaveOffline();
    await OfflineService.clearUnlock(SERVER_ID);
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('offline authorisation', () => {
    it('asks for the password when the vault can be unlocked offline', async () => {
        OfflineService.enterOffline('network');

        await ServerManager._addOfflineServer(SERVER, makeApi());

        expect(queue.push).toHaveBeenCalledTimes(1);

        let item = queue.push.mock.calls[0][0];
        expect(item).toBeInstanceOf(AuthorisationItem);
        expect(item.getTask()).toEqual(
            {
                server   : 's1',
                label    : 'Server',
                password : true,
                offline  : true,
                token    : false,
                providers: []
            }
        );
        expect(ServerManager.isAuthorized.get()).toBe(false);
    });

    it('does nothing while online', async () => {
        await ServerManager._addOfflineServer(SERVER, makeApi());

        expect(queue.push).not.toHaveBeenCalled();
    });

    it('does nothing without a cached keychain', async () => {
        OfflineService.enterOffline('network');
        dependencies.cache.getKeychain.mockResolvedValue(null);

        await ServerManager._addOfflineServer(SERVER, makeApi());

        expect(queue.push).not.toHaveBeenCalled();
    });

    it('does nothing while the client is already authorized', async () => {
        OfflineService.enterOffline('network');

        await ServerManager._addOfflineServer(SERVER, makeApi({authorized: true}));

        expect(queue.push).not.toHaveBeenCalled();
    });

    it('does not queue a second prompt for a server that is already queued', async () => {
        OfflineService.enterOffline('network');
        queue.getItems = () => [{getServerId: () => SERVER_ID}];

        await ServerManager._addOfflineServer(SERVER, makeApi());

        expect(queue.push).not.toHaveBeenCalled();
    });

    it('registers the server from the unlock shortcut without prompting', async () => {
        OfflineService.enterOffline('network');
        let unlock = vi.spyOn(OfflineSession.prototype, 'unlock').mockResolvedValue(true),
            added  = collectEvents('server:added');

        await ServerManager._addOfflineServer(SERVER, makeApi());

        expect(unlock).toHaveBeenCalledWith(expect.anything(), null);
        expect(queue.push).not.toHaveBeenCalled();
        expect(SERVER.setStatus).toHaveBeenCalledWith(SERVER.STATUS_AUTHORIZED);
        expect(ServerManager._servers[SERVER_ID]).toBe(SERVER);
        expect(ServerManager.isAuthorized.get()).toBe(true);
        expect(added.events).toEqual([SERVER]);
        added.stop();
    });

    it('registers the server after the prompt was answered with the password', async () => {
        OfflineService.enterOffline('network');
        let unlock = vi.spyOn(OfflineSession.prototype, 'unlock')
                       .mockResolvedValueOnce(false)
                       .mockResolvedValueOnce(true);
        queue.push.mockImplementation(async (item) => {
            item.setPassword('user-password');

            return item;
        });

        await ServerManager._addOfflineServer(SERVER, makeApi());

        expect(unlock.mock.calls.map((call) => call[1])).toEqual([null, 'user-password']);
        expect(SERVER.setStatus).toHaveBeenCalledWith(SERVER.STATUS_AUTHORIZED);
        expect(ServerManager._servers[SERVER_ID]).toBe(SERVER);
        expect(ServerManager.isAuthorized.get()).toBe(true);
    });

    it('asks again after a rejected password and registers on the next attempt', async () => {
        OfflineService.enterOffline('network');
        let unlock = vi.spyOn(OfflineSession.prototype, 'unlock')
                       .mockResolvedValueOnce(false)
                       .mockResolvedValueOnce(false)
                       .mockResolvedValueOnce(true);
        queue.push.mockImplementation(async (item) => {
            item.setPassword(queue.push.mock.calls.length === 1 ? 'wrong-password':'user-password');

            return item;
        });

        await ServerManager._addOfflineServer(SERVER, makeApi());

        expect(queue.push).toHaveBeenCalledTimes(2);
        expect(queue.push.mock.calls[1][0].getAccepted()).toBe(false);
        expect(unlock.mock.calls.map((call) => call[1])).toEqual([null, 'wrong-password', 'user-password']);
        expect(SERVER.setStatus).toHaveBeenCalledWith(SERVER.STATUS_AUTHORIZED);
        expect(ServerManager._servers[SERVER_ID]).toBe(SERVER);
        expect(ServerManager.isAuthorized.get()).toBe(true);
    });

    it('asks again when the offline unlock throws', async () => {
        OfflineService.enterOffline('network');
        let unlock = vi.spyOn(OfflineSession.prototype, 'unlock')
                       .mockResolvedValueOnce(false)
                       .mockRejectedValueOnce(new Error('IndexedDB unavailable'))
                       .mockResolvedValueOnce(true);
        queue.push.mockImplementation(async (item) => {
            item.setPassword('user-password');

            return item;
        });

        await ServerManager._addOfflineServer(SERVER, makeApi());

        expect(queue.push).toHaveBeenCalledTimes(2);
        expect(unlock).toHaveBeenCalledTimes(3);
        expect(ServerManager._servers[SERVER_ID]).toBe(SERVER);
        expect(ServerManager.isAuthorized.get()).toBe(true);
    });

    it('keeps the badge warning while another server is still prompting', async () => {
        OfflineService.enterOffline('network');
        let unlock = vi.spyOn(OfflineSession.prototype, 'unlock')
                       .mockResolvedValueOnce(false)
                       .mockResolvedValueOnce(true);
        queue.hasItems = () => true;
        queue.push.mockImplementation(async (item) => {
            item.setPassword('user-password');

            return item;
        });

        await ServerManager._addOfflineServer(SERVER, makeApi());

        expect(unlock).toHaveBeenCalledTimes(2);
        expect(ServerManager._servers[SERVER_ID]).toBe(SERVER);
        expect(ServerManager.isAuthorized.get()).toBe(false);
    });

    it('leaves everything untouched when the prompt is cancelled', async () => {
        OfflineService.enterOffline('network');
        let unlock = vi.spyOn(OfflineSession.prototype, 'unlock').mockResolvedValue(false),
            added  = collectEvents('server:added');
        queue.push.mockImplementation(async (item) => {
            item.setPassword('user-password');
            item.setCancelled(true);

            return item;
        });

        await ServerManager._addOfflineServer(SERVER, makeApi());

        expect(unlock).toHaveBeenCalledTimes(1);
        expect(added.events).toEqual([]);
        expect(SERVER.setStatus).not.toHaveBeenCalled();
        expect(ServerManager._servers[SERVER_ID]).toBeUndefined();
        expect(ServerManager.isAuthorized.get()).toBe(false);
        added.stop();
    });

    it('swallows a failed prompt instead of failing the server load', async () => {
        OfflineService.enterOffline('network');
        queue.push.mockRejectedValue(new Error('removed from the queue'));

        await expect(ServerManager._addOfflineServer(SERVER, makeApi())).resolves.toBeUndefined();
        expect(ServerManager._servers[SERVER_ID]).toBeUndefined();
    });
});

describe('registerOfflineServer', () => {
    it('registers a server only once', async () => {
        let added = collectEvents('server:added');

        await ServerManager.registerOfflineServer(SERVER);
        await ServerManager.registerOfflineServer(SERVER);

        expect(added.events).toEqual([SERVER]);
        expect(SERVER.setStatus).toHaveBeenCalledTimes(1);
        expect(ServerManager.isAuthorized.get()).toBe(true);
        added.stop();
    });
});

describe('offline data removal', () => {
    it('purges the cached vault and keychain when a server is deleted', async () => {
        let api = makeApi({authorized: true});
        ApiRepository.findById.mockResolvedValue(api);
        SettingsService.get.mockResolvedValue({getValue: () => null});
        let clearUnlock = vi.spyOn(OfflineService, 'clearUnlock');

        await ServerManager.deleteServer(SERVER);

        expect(dependencies.cache.purgeServer).toHaveBeenCalledWith(SERVER_ID);
        expect(clearUnlock).toHaveBeenCalledWith(SERVER_ID);
    });
});
