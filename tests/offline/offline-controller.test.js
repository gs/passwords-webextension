import {describe, it, expect, vi, beforeEach} from 'vitest';

// The controllers are the seam between the popup banner and the background: the queue, the servers and the
// replay manager are the only things they read, so they are the only things faked here.
const state = vi.hoisted(() => {
    return {
        offline: false, pending: {'s1': 2, 's2': 3},
        create: vi.fn(), servers: vi.fn(), replay: vi.fn(), logError: vi.fn()
    };
});

vi.mock('@js/Offline/OfflineDependencies', () => ({
    default: {create: (...args) => state.create(...args)}
}));
vi.mock('@js/Repositories/ServerRepository', () => ({default: {findAll: () => state.servers()}}));
vi.mock('@js/Manager/ReplayManager', () => ({default: {run: () => state.replay()}}));
vi.mock('@js/Offline/OfflineService', () => ({default: {get offline() { return state.offline; }}}));
vi.mock('@js/Manager/ErrorManager', () => ({default: {logError: (...args) => state.logError(...args)}}));

import StatusGet from '@js/Controller/Offline/Status/Get';
import Sync from '@js/Controller/Offline/Sync';

function reply() {
    return {
        type   : null,
        payload: null,
        setType(type) { this.type = type; return this; },
        setPayload(payload) { this.payload = payload; return this; }
    };
}

const message = {getPayload: () => ({})};

beforeEach(() => {
    state.offline = false;
    state.pending = {'s1': 2, 's2': 3};
    state.create.mockReset();
    state.servers.mockReset();
    state.replay.mockReset();
    state.logError.mockReset();

    state.create.mockImplementation(async () => ({queue: {pendingCount: async (id) => state.pending[id] ?? 0}}));
    state.servers.mockImplementation(async () => [{getId: () => 's1'}, {getId: () => 's2'}]);
});

describe('Offline status controller', () => {
    it('counts the queued changes of every server', async () => {
        state.offline = true;

        let answer = reply();
        await new StatusGet().execute(message, answer);

        expect(answer.type).toBe('offline.status');
        expect(answer.payload).toEqual({offline: true, pending: 5});
    });

    it('answers without a count when the cache is unavailable', async () => {
        state.create.mockImplementation(async () => { throw new Error('no cache'); });

        let answer = reply();
        await new StatusGet().execute(message, answer);

        expect(answer.payload).toEqual({offline: false, pending: 0});
        expect(state.logError).toHaveBeenCalled();
    });
});

describe('Offline sync controller', () => {
    it('answers with the replay result', async () => {
        state.replay.mockImplementation(async () => ({sent: 2, failed: 1, conflicts: 0, dead: 0}));

        let answer = reply();
        await new Sync().execute(message, answer);

        expect(answer.type).toBe('offline.sync');
        expect(answer.payload).toEqual({success: true, sent: 2, failed: 1, conflicts: 0, dead: 0});
    });

    it('answers a failure instead of rejecting', async () => {
        state.replay.mockImplementation(async () => { throw new Error('server not found'); });

        let answer = reply();
        await new Sync().execute(message, answer);

        expect(answer.payload).toEqual({success: false, message: 'server not found'});
        expect(state.logError).toHaveBeenCalled();
    });
});
