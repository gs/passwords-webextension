import {methodFor} from '@js/Offline/OfflineApiRequest';

const OPERATION_RE = /^1\.0\/(password|folder|tag)\/(create|update|delete|restore)$/;

function nextRevision(record, body) {
    return (record?.revision ?? record?.data?.revision ?? body?.revision ?? 0) + 1;
}

async function synthesize(meta, deps) {
    let match = OPERATION_RE.exec(meta.path),
        type = match[1],
        operation = match[2],
        body = {...(meta.body ?? {})};

    // toApiObject() keeps every configured model property, so write bodies carry keys whose value
    // is undefined. Copying those over the cached item would blank real ciphertext fields.
    for(let key in body) {
        if(body[key] === undefined) delete body[key];
    }

    if(operation === 'create') {
        let id = crypto.randomUUID(),
            item = {...body, id, revision: 1};

        // Queue first: a pending record without a queued mutation never replays and never leaves pending.
        await deps.queue.enqueue({serverId: meta.serverId, path: meta.path, method: methodFor(meta.path, meta.method), body: {...body, id}});
        await deps.cache.putItems(type, meta.serverId, [item], 'pending');

        return {id, revision: 1};
    }

    let record = await deps.cache.getRecord(type, meta.serverId, body.id),
        revision = nextRevision(record, body),
        item = {...(record?.data ?? {}), ...body, revision};

    if(record === null) console.warn('Offline write without cached record', meta.path, body.id);

    if(operation === 'delete') item.trashed = true;
    if(operation === 'restore') item.trashed = false;

    // The client's revision is authoritative: the cache can lag behind by one when a write response
    // was never cached, and delete/restore bodies carry the value used for optimistic locking.
    await deps.queue.enqueue({serverId: meta.serverId, path: meta.path, method: methodFor(meta.path, meta.method), body: {...body, revision: body.revision ?? record?.revision}});
    await deps.cache.putItems(type, meta.serverId, [item], 'pending');

    return {revision};
}

export {synthesize};
export default {synthesize};
