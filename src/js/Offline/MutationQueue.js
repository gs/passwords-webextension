const MAX_ATTEMPTS = 5;
const STATE_PENDING = 'pending';
const STATE_CONFLICT = 'conflict';
const STATE_DEAD = 'dead';

const TYPE_RE = /^1\.0\/(password|folder|tag)\//;

function typeOf(path) {
    let match = TYPE_RE.exec(path);

    return match === null ? null : match[1];
}

function isConflict(error) {
    return error?.status === 409 || error?.response?.status === 409;
}

function isNetworkError(error) {
    return error instanceof TypeError || error?.name === 'AbortError';
}

export default class MutationQueue {

    constructor({store, cache, send, now = () => Date.now()}) {
        this._store = store;
        this._cache = cache;
        this._send = send;
        this._now = now;
        this._sequence = 0;
    }

    async enqueue({serverId, path, method, body}) {
        let record = {
            key       : crypto.randomUUID(),
            serverId,
            path,
            method,
            body,
            attempts  : 0,
            sequence  : this._sequence++,
            state     : STATE_PENDING,
            createdAt : this._now()
        };

        await this._store.put('mutations', record);

        return {revision: body?.revision ?? 1, id: body?.id};
    }

    async list(serverId) {
        let records = await this._store.getAllByServer('mutations', serverId);

        // Records queued within the same millisecond share createdAt, so the in-process counter keeps
        // insertion order stable instead of falling back to the random primary key order.
        return records.sort((a, b) => (a.createdAt - b.createdAt) || ((a.sequence ?? 0) - (b.sequence ?? 0)));
    }

    async pendingCount(serverId) {
        return (await this.list(serverId)).length;
    }

    async replay(serverId) {
        let records = await this.list(serverId),
            idMap = await this._cache.getIdMap(serverId),
            result = {sent: 0, failed: 0, conflicts: 0, dead: 0};

        for(let record of records) {
            if(record.state === STATE_DEAD) continue;

            let body = this._applyIdMap(record.body, idMap);

            try {
                let response = await this._send(record.path, record.method, body);
                await this._store.delete('mutations', record.key);
                result.sent++;

                await this._applyServerState(serverId, record, body, response, idMap);
            } catch(error) {
                if(isConflict(error)) {
                    await this._recordConflict(serverId, record, body);
                    await this._store.delete('mutations', record.key);
                    result.conflicts++;
                    continue;
                }

                if(isNetworkError(error)) {
                    record.attempts++;
                    await this._store.put('mutations', record);
                    result.failed++;
                    break;
                }

                record.attempts++;
                if(record.attempts >= MAX_ATTEMPTS) {
                    record.state = STATE_DEAD;
                    await this._store.put('mutations', record);
                    result.dead++;
                    continue;
                }

                await this._store.put('mutations', record);
                result.failed++;
            }
        }

        return result;
    }

    async dropRecord(key) {
        await this._store.delete('mutations', key);
    }

    _applyIdMap(body, idMap) {
        if(body === null || typeof body !== 'object') return body;

        let mapped = {...body};
        if(typeof mapped.id === 'string' && idMap[mapped.id]) mapped.id = idMap[mapped.id];
        if(typeof mapped.folder === 'string' && idMap[mapped.folder]) mapped.folder = idMap[mapped.folder];

        return mapped;
    }

    async _applyServerState(serverId, record, body, response, idMap) {
        let type = typeOf(record.path);
        if(type === null) return;

        if(record.path.endsWith('/create') && response?.id && body.id !== response.id) {
            idMap[body.id] = response.id;
            await this._cache.setIdMap(serverId, idMap);
        }

        // The cached record of a queued create still sits under the local id, and only there can it be
        // marked synced; the server id has a record only for updates. Marking the local id also lets
        // the next sync prune the temp item once the server returns the real one.
        let ids = new Set([response?.id, body?.id]);
        for(let id of ids) {
            if(typeof id === 'string') await this._cache.setLocalState(type, serverId, id, 'synced');
        }
    }

    async _recordConflict(serverId, record, body) {
        let type = typeOf(record.path),
            id = body?.id ?? record.key;

        await this._store.put('conflicts', {
            key       : `${serverId}/${type}/${id}`,
            serverId,
            itemType  : type,
            itemId    : id,
            local     : body,
            remote    : null,
            detectedAt: this._now()
        });

        if(type !== null && typeof body?.id === 'string') {
            await this._cache.setLocalState(type, serverId, body.id, STATE_CONFLICT);
        }
    }
}

export {MAX_ATTEMPTS, STATE_PENDING, STATE_CONFLICT, STATE_DEAD};
