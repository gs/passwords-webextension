import CacheStore from '@js/Offline/CacheStore';
import VaultCache from '@js/Offline/VaultCache';
import MutationQueue from '@js/Offline/MutationQueue';
import OfflineService from '@js/Offline/OfflineService';
import SystemService from '@js/Services/SystemService';

let instance = null;

// Unlock keys live in the session storage area, so they disappear with the browser session and are never
// written to disk. Older platforms have no session area; the service then falls back to its memory store.
function sessionStorage() {
    let area = SystemService.getBrowserApi().storage?.session;
    if(!area) return null;

    return {
        get   : async (key) => (await area.get(key))[key] ?? null,
        set   : async (key, value) => { await area.set({[key]: value}); },
        remove: async (key) => { await area.remove(key); }
    };
}

// The repository is imported lazily because it imports this module; a static import would couple the
// evaluation order of both modules.
async function resolveClient(serverId) {
    let ApiRepository = (await import('@js/Repositories/ApiRepository')).default;

    return await ApiRepository.findById(serverId);
}

export default {
    async create() {
        if(instance !== null) return instance;

        let store = new CacheStore();
        await store.open();

        let cache = new VaultCache(store);

        OfflineService.configure({storage: sessionStorage()});

        // A fresh context starts with the state the other contexts published, and follows their changes, so
        // the popup and the background never disagree about being offline.
        await OfflineService.loadState();
        OfflineService.watchRemoteState(SystemService.getBrowserApi().storage?.session);

        instance = {
            store,
            cache,
            service: OfflineService,
            queue  : new MutationQueue({
                store,
                cache,
                send: async (serverId, path, method, body) => {
                    let client  = await resolveClient(serverId),
                        request = client.getRequest(path).setMethod(method).setData(body);

                    // Replay must reach the server directly: the wrapped request would synthesize and
                    // queue the record again as long as the context is offline.
                    request._offlineBypass = true;

                    let response = await request.send();

                    return response.getData();
                }
            })
        };

        return instance;
    }
};
