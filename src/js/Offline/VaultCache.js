const STORE_BY_TYPE = {
    password: 'passwords',
    folder  : 'folders',
    tag     : 'tags'
};

const META_FIELDS = ['key', 'serverId', 'localState', 'cachedAt'];

export default class VaultCache {

    static get READ_TTL() {
        return 604800000;
    }

    constructor(store, now = () => Date.now()) {
        this._store = store;
        this._now = now;
    }

    async putItems(type, serverId, items, localState = 'synced') {
        let now = this._now();

        for(let item of items) {
            if(!item || !item.id) continue;

            let existing = await this.getRecord(type, serverId, item.id),
                state = localState;

            if(localState === 'synced' && (existing?.localState === 'pending' || existing?.localState === 'conflict')) {
                state = existing.localState;
            }

            await this._store.put(
                STORE_BY_TYPE[type],
                {
                    key       : `${serverId}/${item.id}`,
                    serverId,
                    localState: state,
                    cachedAt  : now,
                    revision  : item.revision ?? null,
                    edited    : item.edited ?? null,
                    data      : item
                }
            );
        }
    }

    async prune(type, serverId, ids) {
        let store = STORE_BY_TYPE[type],
            keep = new Set(ids),
            records = await this._store.getAllByServer(store, serverId),
            removed = 0;

        for(let record of records) {
            if(keep.has(record.data?.id)) continue;
            if(record.localState !== 'synced') continue;

            await this._store.delete(store, record.key);
            removed++;
        }

        return removed;
    }

    async getItems(type, serverId) {
        let records = await this._store.getAllByServer(STORE_BY_TYPE[type], serverId);

        return records
            .filter((record) => !record.data.trashed || record.localState !== 'synced')
            .map((record) => this.toApiData(record));
    }

    async getItem(type, serverId, id) {
        let record = await this._store.get(STORE_BY_TYPE[type], `${serverId}/${id}`);

        return record === null ? null : this.toApiData(record);
    }

    async getRecord(type, serverId, id) {
        return await this._store.get(STORE_BY_TYPE[type], `${serverId}/${id}`);
    }

    toApiData(record) {
        let data = {...record.data};
        for(let field of META_FIELDS) delete data[field];

        return data;
    }

    async setLocalState(type, serverId, id, state) {
        let record = await this.getRecord(type, serverId, id);
        if(record === null) return null;

        record.localState = state;
        await this._store.put(STORE_BY_TYPE[type], record);

        return record;
    }

    async removeItem(type, serverId, id) {
        let key = `${serverId}/${id}`,
            record = await this._store.get(STORE_BY_TYPE[type], key);

        if(record === null) return false;

        await this._store.delete(STORE_BY_TYPE[type], key);

        return true;
    }

    isStale(record) {
        if(!record?.cachedAt) return false;

        return this._now() - record.cachedAt > VaultCache.READ_TTL;
    }

    async setKeychain(serverId, text, meta = {}) {
        let record = (await this._store.get('meta', serverId)) ?? {key: serverId, serverId};

        record.keychainCSEv1r1 = text;
        record.updated = this._now();
        Object.assign(record, meta);

        await this._store.put('meta', record);
    }

    async getKeychain(serverId) {
        let record = await this._store.get('meta', serverId);

        return record?.keychainCSEv1r1 ?? null;
    }

    async setIdMap(serverId, map) {
        let record = (await this._store.get('meta', serverId)) ?? {key: serverId, serverId};

        record.idMap = map;
        await this._store.put('meta', record);
    }

    async getIdMap(serverId) {
        let record = await this._store.get('meta', serverId);

        return record?.idMap ?? {};
    }

    async hasSync(serverId) {
        let record = await this._store.get('meta', serverId);

        return record?.lastSync != null;
    }

    async touch(serverId) {
        let record = (await this._store.get('meta', serverId)) ?? {key: serverId, serverId};

        record.lastSync = this._now();
        await this._store.put('meta', record);
    }

    async purgeServer(serverId) {
        for(let type of Object.values(STORE_BY_TYPE)) await this._store.deleteByServer(type, serverId);
        for(let name of ['mutations', 'conflicts']) await this._store.deleteByServer(name, serverId);
        await this._store.delete('meta', serverId);
    }
}
