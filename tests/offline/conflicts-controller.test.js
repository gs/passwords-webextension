import {describe, it, expect, vi, beforeEach} from 'vitest';

const findAll = vi.fn();
const resolverCalls = [];
const resolver = {
    list   : async () => [{itemType: 'password', itemId: 'p1', local: {label: 'Mail'}, path: '1.0/password/update', dead: false, detectedAt: 1}],
    resolve: async (...args) => { resolverCalls.push(['resolve', ...args]); return {resolved: true}; },
    retry  : async (...args) => { resolverCalls.push(['retry', ...args]); return {resolved: true}; },
    discard: async (...args) => { resolverCalls.push(['discard', ...args]); return {resolved: true}; }
};

vi.mock('@js/Repositories/ServerRepository', () => ({default: {findAll}}));
vi.mock('@js/Offline/OfflineDependencies', () => ({
    default: {
        create: async () => ({resolverFor: () => resolver})
    }
}));

beforeEach(() => {
    resolverCalls.length = 0;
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
});

describe('offline.conflicts.resolve', () => {
    it('routes keep-server to resolve()', async () => {
        let answer = reply();
        const Resolve = (await import('@js/Controller/Offline/Conflicts/Resolve')).default;

        await new Resolve().execute({getPayload: () => ({serverId: 's1', itemType: 'password', itemId: 'p1', action: 'keep-server'})}, answer);

        expect(resolverCalls[0].slice(0, 4)).toEqual(['resolve', 's1', 'password', 'p1']);
        expect(answer.payload).toEqual({success: true, resolved: true});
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

        expect(answer.payload.success).toBe(false);
    });
});
