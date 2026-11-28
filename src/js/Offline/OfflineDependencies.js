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

// The mutation queue replays a record without a server id, so replay uses the first configured client.
async function defaultClient() {
    let ApiRepository = (await import('@js/Repositories/ApiRepository')).default,
        apis          = await ApiRepository.findAll();

    if(apis.length === 0) throw new Error('No client available to send the queued request');

    return apis[0];
}

export default {
    async create() {
        if(instance !== null) return instance;

        let store = new CacheStore();
        await store.open();

        let cache = new VaultCache(store);

        OfflineService.configure({storage: sessionStorage()});

        instance = {
            store,
            cache,
            service: OfflineService,
            queue  : new MutationQueue({
                store,
                cache,
                send: async (path, method, body) => {
                    let client   = await defaultClient(),
                        response = await client.getRequest(path).setMethod(method).setData(body).send();

                    return response.getData();
                }
            })
        };

        return instance;
    }
};
