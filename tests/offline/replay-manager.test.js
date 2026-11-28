import {describe, it, expect, vi} from 'vitest';

// ReplayManager imports the server repository and the dependency singleton, both of which touch browser
// storage when they are constructed.
vi.hoisted(() => {
    globalThis.browser = {
        runtime : {onMessage: {addListener() {}}, sendMessage: async () => {}},
        storage : {onChanged: {addListener() {}}, local: {}, sync: {}, session: {}}
    };
});

import {ReplayManager} from '@js/Manager/ReplayManager';

describe('ReplayManager', () => {
    it('replays every enabled server when back online', async () => {
        let replay = vi.fn(async () => ({sent: 1, failed: 0, conflicts: 0}));
        let manager = new ReplayManager({
            queue    : {replay},
            servers  : async () => [{getId: () => 's1'}, {getId: () => 's2'}],
            subscribe: vi.fn(),
            service  : {leaveOffline: vi.fn(), offline: false}
        });

        let result = await manager.run();

        expect(replay.mock.calls.map((c) => c[0])).toEqual(['s1', 's2']);
        expect(result.sent).toBe(2);
        expect(result.failed).toBe(0);
    });

    it('replays after a server was authorized', async () => {
        let subscribe = vi.fn();
        let manager = new ReplayManager({
            queue    : {replay: vi.fn()},
            servers  : async () => [],
            subscribe,
            service  : {}
        });

        await manager.init();

        expect(subscribe.mock.calls.map((c) => c[0])).toEqual(['offline:leave', 'server:added']);
        expect(subscribe.mock.calls.map((c) => c[0])).not.toContain('session:authorized');
    });

    it('resolves an empty result when run at startup without a queued record', async () => {
        let replay = vi.fn(async () => ({sent: 0, failed: 0, conflicts: 0, dead: 0}));
        let manager = new ReplayManager({
            queue    : {replay},
            servers  : async () => [{getId: () => 's1'}],
            subscribe: vi.fn(),
            service  : {}
        });

        await expect(manager.run()).resolves.toEqual({sent: 0, failed: 0, conflicts: 0, dead: 0});
        expect(replay).toHaveBeenCalledWith('s1');
    });

    it('leaves offline mode after a fully successful replay', async () => {
        let leaveOffline = vi.fn(async () => {});
        let manager = new ReplayManager({
            queue    : {replay: async () => ({sent: 2, failed: 0, conflicts: 0, dead: 0})},
            servers  : async () => [{getId: () => 's1'}],
            subscribe: vi.fn(),
            service  : {leaveOffline}
        });

        await manager.run();

        expect(leaveOffline).toHaveBeenCalledTimes(1);
    });

    it('keeps offline mode when a replay failed', async () => {
        let leaveOffline = vi.fn(async () => {});
        let manager = new ReplayManager({
            queue    : {replay: async () => ({sent: 1, failed: 1, conflicts: 0, dead: 0})},
            servers  : async () => [{getId: () => 's1'}],
            subscribe: vi.fn(),
            service  : {leaveOffline}
        });

        await manager.run();

        expect(leaveOffline).not.toHaveBeenCalled();
    });

    it('does not leave offline mode when nothing was sent', async () => {
        let leaveOffline = vi.fn(async () => {});
        let manager = new ReplayManager({
            queue    : {replay: async () => ({sent: 0, failed: 0, conflicts: 0, dead: 0})},
            servers  : async () => [{getId: () => 's1'}],
            subscribe: vi.fn(),
            service  : {leaveOffline}
        });

        await manager.run();

        expect(leaveOffline).not.toHaveBeenCalled();
    });

    it('sums failed and dead letters of every server', async () => {
        let results = {s1: {sent: 1, failed: 2, conflicts: 1, dead: 1}, s2: {sent: 0, failed: 1, conflicts: 0}};
        let manager = new ReplayManager({
            queue    : {replay: async (serverId) => results[serverId]},
            servers  : async () => [{getId: () => 's1'}, {getId: () => 's2'}],
            subscribe: vi.fn(),
            service  : {}
        });

        let result = await manager.run();

        expect(result).toEqual({sent: 1, failed: 3, conflicts: 1, dead: 1});
    });
});
