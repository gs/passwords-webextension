import {describe, it, expect, vi, beforeEach} from 'vitest';

// The authorisation path is background code with no UI: the only seam worth faking is the cache, so the
// real queue, the real item model and the real offline service take part in the test.
const dependencies = vi.hoisted(() => {
    // ServerManager pulls in the storage singleton, which subscribes to browser storage on construction.
    globalThis.browser = {
        runtime : {onMessage: {addListener() {}}, sendMessage: async () => {}},
        storage : {onChanged: {addListener() {}}, local: {}, sync: {}, session: {}}
    };

    return {cache: {getKeychain: vi.fn()}};
});

vi.mock('@js/Offline/OfflineDependencies', () => ({default: {create: async () => ({cache: dependencies.cache})}}));

import ServerManager from '@js/Manager/ServerManager';
import OfflineService from '@js/Offline/OfflineService';
import AuthorisationItem from '@js/Models/Queue/AuthorisationItem';

const SERVER = {getId: () => 's1', getLabel: () => 'Server'};

let queue;

beforeEach(() => {
    dependencies.cache.getKeychain.mockReset();
    dependencies.cache.getKeychain.mockResolvedValue('cipher');

    queue = {push: vi.fn(async (item) => item), hasItems: () => false};
    ServerManager._authQueue = queue;
    ServerManager.isAuthorized.set(true);

    OfflineService.leaveOffline();
});

describe('offline authorisation', () => {
    it('asks for the password when the vault can be unlocked offline', async () => {
        OfflineService.enterOffline('network');

        await ServerManager._addOfflineServer(SERVER);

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
        await ServerManager._addOfflineServer(SERVER);

        expect(queue.push).not.toHaveBeenCalled();
    });

    it('does nothing without a cached keychain', async () => {
        OfflineService.enterOffline('network');
        dependencies.cache.getKeychain.mockResolvedValue(null);

        await ServerManager._addOfflineServer(SERVER);

        expect(queue.push).not.toHaveBeenCalled();
    });
});
