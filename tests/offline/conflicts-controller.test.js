import {describe, it, expect, vi, beforeEach} from 'vitest';

const findAll = vi.fn();
const list = vi.fn();
const getRecord = vi.fn();
const resolverCalls = [];
const resolver = {
    list   : (...args) => list(...args),
    resolve: async (...args) => { resolverCalls.push(['resolve', ...args]); return {resolved: true}; },
    retry  : async (...args) => { resolverCalls.push(['retry', ...args]); return {resolved: true}; },
    discard: async (...args) => { resolverCalls.push(['discard', ...args]); return {resolved: true}; }
};
const cache = {getRecord};

vi.mock('@js/Repositories/ServerRepository', () => ({default: {findAll}}));
vi.mock('@js/Offline/OfflineDependencies', () => ({
    default: {
        create: async () => ({resolverFor: () => resolver, cache})
    }
}));

beforeEach(() => {
    resolverCalls.length = 0;
    list.mockReset();
    getRecord.mockReset();
    list.mockResolvedValue([{itemType: 'password', itemId: 'p1', local: {label: 'Mail'}, path: '1.0/password/update', dead: false, detectedAt: 1}]);
    getRecord.mockResolvedValue(null);
    findAll.mockResolvedValue([{getId: () => 's1', getLabel: () => 'Cloud'}]);
});

function reply() {
    return {setType(){return this;}, setPayload(payload){this.payload = payload; return this;}};
}

describe('offline.conflicts.list', () => {
    it('lists conflicts across servers with a readable label', async () => {
        let answer = reply();
        const List = (await import('@js/Controller/Offline/Conflicts/List')).default;

        await new List().execute({}, answer);

        expect(answer.payload.conflicts).toEqual([
            {serverId: 's1', serverLabel: 'Cloud', itemType: 'password', itemId: 'p1', label: 'Mail', operation: 'update', dead: false, detectedAt: 1}
        ]);
    });

    it('labels a delete conflict from the cached record', async () => {
        list.mockResolvedValue([{itemType: 'password', itemId: 'p1', local: {id: 'p1', revision: 1}, path: '1.0/password/delete', dead: false, detectedAt: 2}]);
        getRecord.mockResolvedValue({data: {label: 'Mail'}});

        let answer = reply();
        const List = (await import('@js/Controller/Offline/Conflicts/List')).default;

        await new List().execute({}, answer);

        expect(answer.payload.conflicts[0].label).toBe('Mail');
        expect(answer.payload.conflicts[0].operation).toBe('delete');
        expect(getRecord).toHaveBeenCalledWith('password', 's1', 'p1');
    });

    it('falls back to the item id when a delete conflict has no cached record', async () => {
        list.mockResolvedValue([{itemType: 'password', itemId: 'p1', local: {id: 'p1', revision: 1}, path: '1.0/password/delete', dead: false, detectedAt: 2}]);

        let answer = reply();
        const List = (await import('@js/Controller/Offline/Conflicts/List')).default;

        await new List().execute({}, answer);

        expect(answer.payload.conflicts[0].label).toBe('p1');
    });
});

describe('offline.conflicts.resolve', () => {
    it('routes keep-server to resolve()', async () => {
        let answer = reply();
        const Resolve = (await import('@js/Controller/Offline/Conflicts/Resolve')).default;

        await new Resolve().execute({getPayload: () => ({serverId: 's1', itemType: 'password', itemId: 'p1', action: 'keep-server'})}, answer);

        expect(resolverCalls[0].slice(0, 4)).toEqual(['resolve', 's1', 'password', 'p1']);
        expect(answer.payload).toEqual({success: true, resolved: true, message: null});
    });

    it('routes retry and discard to their own methods', async () => {
        const Resolve = (await import('@js/Controller/Offline/Conflicts/Resolve')).default;

        for(let action of ['retry', 'discard']) {
            let answer = reply();
            await new Resolve().execute({getPayload: () => ({serverId: 's1', itemType: 'password', itemId: 'p1', action})}, answer);
        }

        expect(resolverCalls.map((call) => call[0])).toEqual(['retry', 'discard']);
    });

    it('never rejects on an unknown action', async () => {
        let answer = reply();
        const Resolve = (await import('@js/Controller/Offline/Conflicts/Resolve')).default;

        await new Resolve().execute({getPayload: () => ({serverId: 's1', itemType: 'password', itemId: 'p1', action: 'nuke'})}, answer);

        expect(answer.payload).toEqual({success: false, resolved: false, message: 'Unknown action nuke'});
    });

    it('replies instead of rejecting when the message has no payload', async () => {
        let answer = reply();
        const Resolve = (await import('@js/Controller/Offline/Conflicts/Resolve')).default;

        let promise = new Resolve().execute({getPayload: () => null}, answer);

        await expect(promise).resolves.toBeUndefined();
        expect(answer.payload).toEqual({success: false, resolved: false, message: 'Invalid conflict payload'});
        expect(resolverCalls).toEqual([]);
    });

    it('refuses a payload without an item id without touching the store', async () => {
        let answer = reply();
        const Resolve = (await import('@js/Controller/Offline/Conflicts/Resolve')).default;

        await new Resolve().execute({getPayload: () => ({serverId: 's1', itemType: 'password', action: 'keep-server'})}, answer);

        expect(answer.payload).toEqual({success: false, resolved: false, message: 'Invalid conflict payload'});
        expect(resolverCalls).toEqual([]);
    });
});
