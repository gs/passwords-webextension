import {describe, it, expect} from 'vitest';
import UuidHelper from '@js/Helper/UuidHelper';

describe('test harness', () => {
    it('resolves @js alias', () => {
        expect(UuidHelper.generate()).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('provides indexedDB', () => {
        expect(typeof indexedDB.open).toBe('function');
    });
});
