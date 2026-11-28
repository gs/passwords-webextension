import {methodFor} from '@js/Offline/OfflineApiRequest';

const OPERATION_RE = /^1\.0\/(password|folder|tag)\/(create|update|delete|restore)$/;

function nextRevision(record) {
    return (record?.revision ?? record?.data?.revision ?? 0) + 1;
}

async function synthesize(meta, deps) {
    let match = OPERATION_RE.exec(meta.path),
        type = match[1],
        operation = match[2],
        body = {...(meta.body ?? {})};

    if(operation === 'create') {
        let id = crypto.randomUUID(),
            item = {...body, id, revision: 1};

        await deps.cache.putItems(type, meta.serverId, [item], 'pending');
        await deps.queue.enqueue({serverId: meta.serverId, path: meta.path, method: methodFor(meta.path, meta.method), body: {...body, id}});

        return {id, revision: 1};
    }

    let record = await deps.cache.getRecord(type, meta.serverId, body.id),
        revision = nextRevision(record),
        item = {...(record?.data ?? {}), ...body, revision};

    if(operation === 'delete') item.trashed = true;
    if(operation === 'restore') item.trashed = false;

    await deps.cache.putItems(type, meta.serverId, [item], 'pending');
    await deps.queue.enqueue({serverId: meta.serverId, path: meta.path, method: methodFor(meta.path, meta.method), body: {...body, revision: record?.revision ?? body.revision}});

    return {revision};
}

export {synthesize};
export default {synthesize};
