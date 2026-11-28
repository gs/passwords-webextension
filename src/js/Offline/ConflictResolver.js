export default class ConflictResolver {

    constructor({store, cache, fetchRemote}) {
        this._store = store;
        this._cache = cache;
        this._fetchRemote = fetchRemote;
    }

    async list(serverId) {
        return await this._store.getAllByServer('conflicts', serverId);
    }

    async resolve(serverId, itemType, itemId, policy) {
        let key = `${serverId}/${itemType}/${itemId}`,
            conflict = await this._store.get('conflicts', key);

        if(conflict === null) return {resolved: false};

        let remote = await this._fetchRemote(itemType, itemId);

        switch(policy) {
            case 'keep-local':
                await this._keepLocal(serverId, itemType, conflict, remote);
                break;
            case 'keep-server':
                await this._keepServer(serverId, itemType, itemId, remote);
                break;
            case 'duplicate':
                await this._duplicate(serverId, itemType, itemId, conflict, remote);
                break;
            default:
                // Falling through would delete the conflict without applying anything and lose the local data.
                throw new Error(`Unknown conflict policy ${policy}`);
        }

        await this._store.delete('conflicts', key);

        return {resolved: true};
    }

    async _keepServer(serverId, itemType, itemId, remote) {
        await this._cache.putItems(itemType, serverId, [remote], 'synced');

        // putItems keeps a pending/conflict state even for a synced write, so accepting the server version
        // has to clear the local state explicitly.
        await this._cache.setLocalState(itemType, serverId, itemId, 'synced');
    }

    async _keepLocal(serverId, itemType, conflict, remote) {
        // The remote revision is the base the server accepts, so it is what makes the queued write win.
        let body = {...conflict.local, revision: remote.revision};

        await this._store.put('mutations', this._mutation(serverId, itemType, 'update', 'PATCH', body));
        await this._cache.putItems(itemType, serverId, [body], 'pending');
    }

    async _duplicate(serverId, itemType, itemId, conflict, remote) {
        let copy = {...conflict.local, id: crypto.randomUUID(), revision: 1};

        await this._store.put('mutations', this._mutation(serverId, itemType, 'create', 'POST', copy));
        await this._cache.putItems(itemType, serverId, [copy], 'pending');
        await this._keepServer(serverId, itemType, itemId, remote);
    }

    _mutation(serverId, itemType, endpoint, method, body) {
        return {
            key       : crypto.randomUUID(),
            serverId,
            path      : `1.0/${itemType}/${endpoint}`,
            method,
            body,
            attempts  : 0,
            state     : 'pending',
            createdAt : Date.now()
        };
    }
}
