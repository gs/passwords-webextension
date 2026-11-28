const ITEM = '(?:password|folder|tag)';
const READ_RE = new RegExp(`^1\\.0/${ITEM}/(?:list|find|show)$`);
const WRITE_RE = new RegExp(`^1\\.0/${ITEM}/(?:create|update|delete|restore)$`);
const TYPE_RE = /^1\.0\/(password|folder|tag)\//;
const TIMEOUT = 10000;

function classify(path) {
    if(typeof path !== 'string') return 'ignored';
    if(READ_RE.test(path)) return 'read';
    if(WRITE_RE.test(path)) return 'write';

    return 'ignored';
}

function typeOf(path) {
    let match = TYPE_RE.exec(path);

    return match === null ? null : match[1];
}

function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {status, headers: {'content-type': 'application/json'}});
}

function isNetworkError(error) {
    return error instanceof TypeError || error?.name === 'AbortError';
}

async function withTimeout(send, url, options) {
    let controller = new AbortController(),
        timer = setTimeout(() => controller.abort(), TIMEOUT);

    try {
        return await send(url, {...options, signal: controller.signal});
    } finally {
        clearTimeout(timer);
    }
}

async function readCached(meta, deps) {
    let type = typeOf(meta.path);

    if(meta.path.endsWith('/show')) {
        return await deps.cache.getItem(type, meta.serverId, meta.body?.id);
    }

    return await deps.cache.getItems(type, meta.serverId);
}

async function handle(meta, url, options, send, deps) {
    let kind = classify(meta.path);

    if(kind === 'ignored') return await send(url, options);

    if(!deps.service.offline) {
        try {
            let response = await withTimeout(send, url, options);

            if(kind === 'read' && response.ok) {
                let data = await response.clone().json();
                await deps.cache.putItems(typeOf(meta.path), meta.serverId, Array.isArray(data) ? data : [data]);
            }

            return response;
        } catch(error) {
            if(!isNetworkError(error)) throw error;
            deps.service.enterOffline('network');
        }
    }

    if(kind === 'write') {
        let data = await deps.queue.enqueue({serverId: meta.serverId, path: meta.path, method: meta.method, body: meta.body});
        return jsonResponse(data);
    }

    let cached = await readCached(meta, deps);

    // An empty list means the type was never synced for this server, so there is nothing to serve.
    if(cached === null || (Array.isArray(cached) && cached.length === 0)) {
        return jsonResponse({message: 'No cached data available offline'}, 503);
    }

    return jsonResponse(cached);
}

function wrap(request, deps) {
    let meta = {serverId: null, path: null, method: 'GET', body: null},
        setPath = request.setPath.bind(request),
        setMethod = request.setMethod.bind(request),
        setData = request.setData.bind(request),
        execute = request._executeRequest.bind(request);

    meta.serverId = request._api.getServer().getId();

    request.setPath = (path) => { meta.path = path; return setPath(path); };
    request.setMethod = (method) => { meta.method = method; return setMethod(method); };
    request.setData = (data) => { meta.body = data; return setData(data); };
    request._executeRequest = (url, options) => handle(meta, url, options, execute, deps);

    return request;
}

export {classify, handle, wrap, typeOf};
export default {classify, handle, wrap, typeOf};
