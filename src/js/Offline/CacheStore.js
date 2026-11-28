const DB_VERSION = 1;

export default class CacheStore {

    static get STORES() {
        return ['passwords', 'folders', 'tags', 'meta', 'mutations', 'conflicts'];
    }

    constructor(name = 'passwords-offline', factory = indexedDB) {
        this._name = name;
        this._factory = factory;
        this._db = null;
    }

    open() {
        if(this._db !== null) return Promise.resolve(this._db);

        return new Promise((resolve, reject) => {
            let request = this._factory.open(this._name, DB_VERSION);

            request.onupgradeneeded = () => {
                let db = request.result;
                for(let name of CacheStore.STORES) {
                    if(db.objectStoreNames.contains(name)) continue;
                    let objectStore = db.createObjectStore(name, {keyPath: 'key'});
                    if(name !== 'meta') objectStore.createIndex('serverId', 'serverId');
                }
            };
            request.onsuccess = () => {
                this._db = request.result;
                resolve(this._db);
            };
            // Without this the promise never settles when another tab holds an older connection open.
            request.onblocked = () => reject(new Error('IndexedDB open blocked'));
            request.onerror = () => reject(request.error);
        });
    }

    async put(store, record) {
        await this._run(store, 'readwrite', (objectStore) => objectStore.put(record));
        return record;
    }

    async get(store, key) {
        let result = await this._run(store, 'readonly', (objectStore) => objectStore.get(key));
        return result ?? null;
    }

    async delete(store, key) {
        await this._run(store, 'readwrite', (objectStore) => objectStore.delete(key));
    }

    async getAll(store) {
        let result = await this._run(store, 'readonly', (objectStore) => objectStore.getAll());
        return result ?? [];
    }

    async getAllByServer(store, serverId) {
        let result = await this._run(
            store,
            'readonly',
            (objectStore) => objectStore.index('serverId').getAll(serverId)
        );
        return result ?? [];
    }

    async deleteByServer(store, serverId) {
        let records = await this.getAllByServer(store, serverId);
        for(let record of records) await this.delete(store, record.key);
        return records.length;
    }

    async clear(store) {
        await this._run(store, 'readwrite', (objectStore) => objectStore.clear());
    }

    async close() {
        if(this._db === null) return;
        this._db.close();
        this._db = null;
    }

    async _run(store, mode, operation) {
        let db = await this.open();

        return new Promise((resolve, reject) => {
            let transaction = db.transaction([store], mode),
                request = operation(transaction.objectStore(store));

            request.onerror = () => reject(request.error);
            transaction.oncomplete = () => resolve(request ? request.result : undefined);
            transaction.onabort = () => reject(transaction.error ?? request?.error ?? new Error('Transaction aborted'));
        });
    }
}
