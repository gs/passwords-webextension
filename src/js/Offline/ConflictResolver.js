import {STATE_DEAD} from '@js/Offline/MutationQueue';

const OPERATION_RE = /^1\.0\/(?:password|folder|tag)\/(create|update|delete|restore)$/;

function operationOf(conflict) {
    let match = OPERATION_RE.exec(conflict.path ?? '');

    return match === null ? null : match[1];
}

// Delete and restore requests carry only id and revision, so a body without content fields cannot be used
// to rebuild or duplicate the item.
function hasContent(local) {
    return local !== null && typeof local === 'object' && (local.label != null || local.password != null);
}

export default class ConflictResolver {

    constructor({store, cache, fetchRemote}) {
        this._store = store;
        this._cache = cache;
        this._fetchRemote = fetchRemote;
        this._running = new Set();
    }

    async list(serverId) {
        return await this._store.getAllByServer('conflicts', serverId);
    }

    async resolve(serverId, itemType, itemId, policy) {
        let key = `${serverId}/${itemType}/${itemId}`;

        // A double click or a second context in this process would otherwise run the policy twice and
        // enqueue the same write twice; the key is taken before the first await so the guard holds.
        if(this._running.has(key)) return {resolved: false};

        this._running.add(key);

        try {
            let conflict = await this._store.get('conflicts', key);

            if(conflict === null) return {resolved: false};

            let remote = await this._fetchRemote(itemType, itemId);

            // Without the server version nothing can be resolved, and resolving anyway would delete the
            // conflict and mark the stale local data as synced.
            if(!remote || typeof remote !== 'object' || remote.id !== itemId) {
                return {resolved: false};
            }

            switch(policy) {
                case 'keep-local':
                    await this._keepLocal(serverId, itemType, itemId, conflict, remote);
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
        } finally {
            this._running.delete(key);
        }
    }

    async retry(serverId, itemType, itemId) {
        let key = `${serverId}/${itemType}/${itemId}`;

        // Discard deletes the queued mutations, so a retry that interleaves with it would put a pending
        // mutation back for an item the user just discarded.
        if(this._running.has(key)) return {resolved: false};

        this._running.add(key);

        try {
            let conflict = await this._store.get('conflicts', key);

            if(conflict === null) return {resolved: false};

            for(let record of await this._mutationsFor(serverId, itemId)) {
                record.attempts = 0;
                record.state = 'pending';
                await this._store.put('mutations', record);
            }

            await this._cache.setLocalState(itemType, serverId, itemId, 'pending');
            await this._store.delete('conflicts', key);

            return {resolved: true};
        } finally {
            this._running.delete(key);
        }
    }

    async discard(serverId, itemType, itemId) {
        let key = `${serverId}/${itemType}/${itemId}`;

        if(this._running.has(key)) return {resolved: false};

        this._running.add(key);

        try {
            let conflict = await this._store.get('conflicts', key);

            if(conflict === null) return {resolved: false};

            // Only the dead writes are given up on; anything queued after the dead letter is the user's
            // newer intent and must survive.
            for(let record of await this._mutationsFor(serverId, itemId)) {
                if(record.state === STATE_DEAD) await this._store.delete('mutations', record.key);
            }

            let remaining = await this._mutationsFor(serverId, itemId);

            if(remaining.length === 0) {
                await this._cache.removeItem(itemType, serverId, itemId);
            } else {
                await this._cache.setLocalState(itemType, serverId, itemId, 'pending');
            }

            await this._store.delete('conflicts', key);

            return {resolved: true};
        } finally {
            this._running.delete(key);
        }
    }

    async _mutationsFor(serverId, itemId) {
        let records = await this._store.getAllByServer('mutations', serverId),
            idMap = await this._cache.getIdMap(serverId),
            // A queued create keeps the temporary local id while the conflict is keyed by the server id the
            // replay assigned, so both ids have to match.
            ids = new Set([itemId, ...Object.keys(idMap).filter((key) => idMap[key] === itemId)]);

        return records.filter((record) => ids.has(record.body?.id));
    }

    async _keepServer(serverId, itemType, itemId, remote) {
        await this._cache.putItems(itemType, serverId, [remote], 'synced');

        // putItems keeps a pending/conflict state even for a synced write, so accepting the server version
        // has to clear the local state explicitly.
        await this._cache.setLocalState(itemType, serverId, itemId, 'synced');
    }

    async _keepLocal(serverId, itemType, itemId, conflict, remote) {
        let operation = operationOf(conflict);

        // A delete/restore body has no content to update, and replaying it as the original operation is what
        // makes the local intent win; rewriting it to an update would drop the deletion and upload nothing.
        if(operation === 'delete' || operation === 'restore') {
            // The remote revision is the base the server accepts, so it is what makes the queued write win.
            await this._store.put(
                'mutations',
                this._mutation(serverId, conflict.path, conflict.method, {id: itemId, revision: remote.revision})
            );
            await this._cache.setLocalState(itemType, serverId, itemId, 'pending');

            return;
        }

        let local = conflict.local ?? {},
            body = {...local, id: itemId, revision: remote.revision};

        await this._store.put('mutations', this._mutation(serverId, `1.0/${itemType}/update`, 'PATCH', body));

        if(hasContent(local)) {
            await this._cache.putItems(itemType, serverId, [body], 'pending');
        } else {
            // An older conflict without path, or a content-less update, must not overwrite the cached item
            // with a body that would wipe its label, username and password.
            await this._cache.setLocalState(itemType, serverId, itemId, 'pending');
        }
    }

    async _duplicate(serverId, itemType, itemId, conflict, remote) {
        let operation = operationOf(conflict);

        // The recorded body has no content for delete/restore, and duplicating a content-less body would post
        // a blank item. Throwing before the conflict is deleted keeps it around for a usable policy.
        if(operation === 'delete' || operation === 'restore' || !hasContent(conflict.local)) {
            throw new Error('Cannot duplicate a delete/restore conflict');
        }

        let copy = {...conflict.local, id: crypto.randomUUID(), revision: 1};

        await this._store.put('mutations', this._mutation(serverId, `1.0/${itemType}/create`, 'POST', copy));
        await this._cache.putItems(itemType, serverId, [copy], 'pending');
        await this._keepServer(serverId, itemType, itemId, remote);
    }

    _mutation(serverId, path, method, body) {
        let now = Date.now();

        return {
            key       : crypto.randomUUID(),
            serverId,
            path,
            method,
            body,
            attempts  : 0,
            sequence  : now,
            state     : 'pending',
            createdAt : now
        };
    }
}
