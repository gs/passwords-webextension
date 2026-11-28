import {describe, it, expect, beforeEach} from 'vitest';
import {OfflineService as OfflineServiceClass} from '@js/Offline/OfflineService';

let service, events, clock, storage;

function makeService(sharedEvents = []) {
    return new OfflineServiceClass({
        now      : () => clock,
        emitEvent: (name) => sharedEvents.push(name),
        storage  : {
            get   : (key) => Promise.resolve(storage.get(key) ?? null),
            set   : (key, value) => { storage.set(key, value); return Promise.resolve(); },
            remove: (key) => { storage.delete(key); return Promise.resolve(); }
        }
    });
}

beforeEach(() => {
    clock = 1000;
    events = [];
    storage = new Map();

    service = makeService(events);
});

describe('OfflineService', () => {
    it('emits enter and leave once', async () => {
        await service.enterOffline('network');
        await service.enterOffline('network');
        expect(events).toEqual(['offline:enter']);
        expect(service.offline).toBe(true);

        await service.leaveOffline();
        expect(events).toEqual(['offline:enter', 'offline:leave']);
        expect(service.offline).toBe(false);
    });

    it('keeps unlocked keys until ttl expires', async () => {
        await service.setUnlock('s1', ['aabb'], 60000);
        expect(await service.getUnlock('s1')).toEqual(['aabb']);

        clock += 60001;
        expect(await service.getUnlock('s1')).toBe(null);
    });

    it('clears unlock material', async () => {
        await service.setUnlock('s1', ['aabb'], 60000);
        await service.clearUnlock('s1');
        expect(await service.getUnlock('s1')).toBe(null);
    });

    it('shares the state with other contexts', async () => {
        await service.enterOffline('network');

        let otherEvents = [],
            other = makeService(otherEvents);

        expect(await other.loadState()).toBe(true);
        expect(other.offline).toBe(true);
        expect(other.reason).toBe('network');

        await service.leaveOffline();

        other.applyRemoteState({offline: false, reason: null});
        expect(other.offline).toBe(false);
        expect(otherEvents).toEqual(['offline:enter', 'offline:leave']);
    });

    it('emits no event when a remote state repeats the current state', async () => {
        await service.enterOffline('network');

        service.applyRemoteState({offline: true, reason: 'network'});

        expect(events).toEqual(['offline:enter']);
    });

    it('follows the state other contexts publish', async () => {
        let listener = null,
            published = [],
            area = {onChanged: {addListener: (fn) => { listener = fn; }}};

        service.watchRemoteState(area, (offline) => published.push(offline));
        service.watchRemoteState(area, () => { throw new Error('installed twice'); });

        listener({'offline.unlock.s1': {newValue: null}});
        expect(published).toEqual([]);

        listener({'offline.state': {newValue: {offline: true, reason: 'network'}}});
        expect(service.offline).toBe(true);
        expect(events).toEqual(['offline:enter']);
        expect(published).toEqual([true]);

        listener({'offline.state': {newValue: {offline: false, reason: null}}});
        expect(service.offline).toBe(false);
        expect(events).toEqual(['offline:enter', 'offline:leave']);
        expect(published).toEqual([true, false]);
    });
});
