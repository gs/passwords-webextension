import {synthesize} from '@js/Offline/OfflineWriteSynthesizer';

const ITEM = '(?:password|folder|tag)';
const READ_RE = new RegExp(`^1\\.0/${ITEM}/(?:list|find|show)$`);
const WRITE_RE = new RegExp(`^1\\.0/${ITEM}/(?:create|update|delete|restore)$`);
const TYPE_RE = /^1\.0\/(password|folder|tag)\//;
const OPERATION_METHOD = {create: 'POST', update: 'PATCH', delete: 'DELETE', restore: 'PATCH'};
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

function methodFor(path, fallback) {
    let match = /\/(create|update|delete|restore)$/.exec(path);

    return match === null ? fallback : OPERATION_METHOD[match[1]];
}

function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {status, headers: {'content-type': 'application/json'}});
}

function isNetworkError(error) {
    return error instanceof TypeError || error?.name === 'AbortError';
}

async function withTimeout(send, url, options) {
    let controller = new AbortController(),
        timer = setTimeout(() => controller.abort(), TIMEOUT),
        signal = options.signal
            ? (AbortSignal.any ? AbortSignal.any([options.signal, controller.signal]) : options.signal)
            : controller.signal;

    try {
        return await send(url, {...options, signal});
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

function isJson(response) {
    let type = response.headers.get('content-type') ?? '';

    return response.ok && type.includes('application/json');
}

// The cache is best effort: a failing write must not reject a response the server already sent.
async function writeCache(meta, response, deps) {
    if(!isJson(response)) return;

    try {
        let data = await response.clone().json(),
            items = Array.isArray(data) ? data : [data];

        await deps.cache.putItems(typeOf(meta.path), meta.serverId, items);

        if(meta.path.endsWith('/list')) {
            await deps.cache.touch(meta.serverId);
            await deps.cache.prune(typeOf(meta.path), meta.serverId, items.map((item) => item.id));
        }
    } catch(error) {
        console.warn('Offline cache write failed', error);
    }
}

async function handle(meta, url, options, send, deps) {
    let kind = classify(meta.path);

    if(kind === 'ignored') {
        let response = await withTimeout(send, url, options);

        // Ignored endpoints always reach the network, so they are the only probe available once the
        // context is offline; a successful keepalive or settings call proves the server is reachable.
        if(deps.service.offline && typeof deps.service.leaveOffline === 'function') deps.service.leaveOffline();

        return response;
    }

    if(!deps.service.offline) {
        try {
            let response = await withTimeout(send, url, options);

            // A request that succeeded proves the server is reachable again; a concurrent failure may have
            // switched the context to cache while this one was in flight.
            if(deps.service.offline && typeof deps.service.leaveOffline === 'function') deps.service.leaveOffline();

            if(kind === 'read') await writeCache(meta, response, deps);

            return response;
        } catch(error) {
            if(!isNetworkError(error)) throw error;
            deps.service.enterOffline('network');
        }
    }

    if(kind === 'write') {
        return jsonResponse(await synthesize(meta, deps));
    }

    let cached = await readCached(meta, deps);

    // An empty cache only means "never synced" for a server without a completed sync; a synced
    // server legitimately answers with an empty list when it holds no items of that type.
    if(cached === null) return jsonResponse({message: 'No cached data available offline'}, 503);

    if(Array.isArray(cached) && cached.length === 0 && !(await deps.cache.hasSync(meta.serverId))) {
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
    request._executeRequest = (url, options) => {
        if(request._offlineBypass === true) return execute(url, options);

        return handle(meta, url, options, execute, deps);
    };

    return request;
}

export {classify, handle, wrap, methodFor, typeOf};
export default {classify, handle, wrap, methodFor, typeOf};
