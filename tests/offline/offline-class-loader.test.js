import {describe, it, expect, vi} from 'vitest';
import OfflineClassLoader from '@js/Offline/OfflineClassLoader';

// Mirrors the ApiRequest constructor contract: the request keeps the client that created it.
class FakeRequest {
    constructor(api) { this._api = api; }
    setPath(v) { this._path = v; return this; }
    setMethod(v) { this._method = v; return this; }
    setData(v) { this._data = v; return this; }
    async _executeRequest() { return new Response('{}', {status: 200}); }
}

function fakeClient() {
    return {getServer: () => ({getId: () => 's1'})};
}

describe('OfflineClassLoader', () => {
    it('wraps network.request instances built from overrides', async () => {
        let cache = {getItems: vi.fn(async () => [{id: 'p1', label: 'cached'}])};
        let deps = {cache, service: {offline: true, enterOffline: vi.fn()}, queue: {}};
        let loader = new OfflineClassLoader({'network.request': FakeRequest}, deps);

        let request = loader.getClass('network.request', fakeClient());
        request.setPath('1.0/password/list');

        let response = await request._executeRequest('u', {});
        expect(await response.json()).toEqual([{id: 'p1', label: 'cached'}]);
        expect(cache.getItems).toHaveBeenCalledWith('password', 's1');
    });

    it('leaves other classes untouched', () => {
        let loader = new OfflineClassLoader({}, {cache: {}, service: {}, queue: {}});
        expect(loader.getClass('network.response', {})).toBeDefined();
    });

    it('returns the raw request when the offline dependencies are unavailable', async () => {
        let loader = new OfflineClassLoader({'network.request': FakeRequest}, null);

        let request = loader.getClass('network.request', fakeClient());
        request.setPath('1.0/password/list');

        // The wrapper installs an own _executeRequest; without dependencies the prototype method must survive.
        expect(Object.prototype.hasOwnProperty.call(request, '_executeRequest')).toBe(false);

        let response = await request._executeRequest('u', {});
        expect(await response.text()).toBe('{}');
    });
});
