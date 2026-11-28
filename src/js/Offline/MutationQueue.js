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

function statusOf(error) {
    return error?.status ?? error?.response?.status ?? null;
}

// Statuses that report a temporary condition instead of a fault in the write itself. The record must stay
// queued without burning an attempt, otherwise a maintenance window would discard the user's changes.
function isRetryable(error) {
    let status = statusOf(error);

    if(status === null) return true;
    if([401, 403, 408, 412, 425, 429].includes(status)) return true;

    return status >= 500 && status <= 599;
}

export default class MutationQueue {

    constructor({store, cache, send, now = () => Date.now()}) {
        this._store = store;
        this._cache = cache;
        this._send = send;
        this._now = now;
        this._sequence = 0;
        this._running = false;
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
        let records = await this.list(serverId);

        return records.filter((record) => record.state !== STATE_DEAD).length;
    }

    async replay(serverId) {
        if(this._running) {
            return {sent: 0, failed: 0, conflicts: 0, dead: 0};
        }

        this._running = true;

        try {
            let records = await this.list(serverId),
                idMap = await this._cache.getIdMap(serverId),
                result = {sent: 0, failed: 0, conflicts: 0, dead: 0};

            for(let record of records) {
                if(record.state === STATE_DEAD) continue;

                let body = this._applyIdMap(record.body, idMap);

                try {
                    let response = await this._send(record.serverId, record.path, record.method, body);
                    await this._store.delete('mutations', record.key);
                    result.sent++;

                    // Bookkeeping runs after the send succeeded, so a failing cache write must not send the
                    // record back into the queue where it would be replayed although the server applied it.
                    try {
                        await this._applyServerState(serverId, record, body, response, idMap);
                    } catch(error) {
                        console.warn('Offline queue bookkeeping failed', error);
                    }
                } catch(error) {
                    if(isConflict(error)) {
                        try {
                            await this._recordConflict(serverId, record, body);
                        } catch(bookkeepingError) {
                            console.warn('Offline conflict bookkeeping failed', bookkeepingError);
                        }

                        await this._store.delete('mutations', record.key);
                        result.conflicts++;
                        continue;
                    }

                    // The send never reached the server, so the record is not at fault and must survive
                    // unchanged: burning an attempt here would dead-letter a change the server never saw.
                    if(isNetworkError(error)) {
                        result.failed++;
                        break;
                    }

                    // The server answered with a temporary condition; retrying later may succeed, so the
                    // record stays queued with its attempt count untouched.
                    if(isRetryable(error)) {
                        result.failed++;
                        break;
                    }

                    record.attempts++;
                    if(record.attempts >= MAX_ATTEMPTS) {
                        record.state = STATE_DEAD;
                        await this._store.put('mutations', record);

                        // Without this the cached record stays 'pending' forever: putItems preserves pending,
                        // so the banner badge would never reach zero.
                        try {
                            let type = typeOf(record.path),
                                id = record.body?.id;

                            if(type !== null && typeof id === 'string') {
                                await this._cache.setLocalState(type, serverId, id, STATE_DEAD);
                            }

                            // A dead letter is a write the server rejected for good, so it is kept as a
                            // conflict even though a later replay will never send it again.
                            await this._recordConflict(serverId, record, body, true);
                        } catch(error) {
                            console.warn('Offline queue dead-letter bookkeeping failed', error);
                        }

                        result.dead++;
                        continue;
                    }

                    await this._store.put('mutations', record);
                    result.failed++;
                }
            }

            return result;
        } finally {
            this._running = false;
        }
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

    async _recordConflict(serverId, record, body, dead = false) {
        let type = typeOf(record.path),
            id = body?.id ?? record.key,
            key = `${serverId}/${type}/${id}`;

        // A write that dead-letters after a conflict was already recorded must not overwrite the
        // conflicting local data the user can still resolve.
        if(dead && (await this._store.get('conflicts', key)) !== null) return;

        await this._store.put('conflicts', {
            key,
            serverId,
            itemType  : type,
            itemId    : id,
            path      : record.path,
            method    : record.method,
            local     : body,
            remote    : null,
            detectedAt: this._now(),
            ...(dead ? {dead: true} : {})
        });

        // The dead state is already written by the caller; the conflict marker must not replace it.
        if(!dead && type !== null && typeof body?.id === 'string') {
            await this._cache.setLocalState(type, serverId, body.id, STATE_CONFLICT);
        }
    }
}

export {MAX_ATTEMPTS, STATE_PENDING, STATE_CONFLICT, STATE_DEAD};
