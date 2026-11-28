import {describe, it, expect, beforeEach} from 'vitest';
import {OfflineService as OfflineServiceClass} from '@js/Offline/OfflineService';

let service, events, clock, storage;

beforeEach(() => {
    clock = 1000;
    events = [];
    storage = new Map();

    service = new OfflineServiceClass({
        now      : () => clock,
        emitEvent: (name) => events.push(name),
        storage  : {
            get   : (key) => Promise.resolve(storage.get(key) ?? null),
            set   : (key, value) => { storage.set(key, value); return Promise.resolve(); },
            remove: (key) => { storage.delete(key); return Promise.resolve(); }
        }
    });
});

describe('OfflineService', () => {
    it('emits enter and leave once', async () => {
        service.enterOffline('network');
        service.enterOffline('network');
        expect(events).toEqual(['offline:enter']);
        expect(service.offline).toBe(true);

        service.leaveOffline();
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
});
