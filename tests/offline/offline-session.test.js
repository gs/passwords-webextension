import {describe, it, expect, vi} from 'vitest';
import DefaultClassLoader from 'passwords-client/default-class-loader';
import {OfflineSession} from '@js/Offline/OfflineSession';

const SERVER_ID = 's1';
const PASSWORD = 'user-password';
const ITEM = {url: '', label: 'label', notes: '', password: 'secret', username: '', customFields: ''};

// Real passwords-client classes: only the surrounding client, the server and the session are stubs, so the
// keychain import/export and the encryption itself are the code that ships in the extension.
function realClient(serverId = SERVER_ID) {
    let classes = new DefaultClassLoader();
    classes.setInstance('classes', classes);

    let session = {authorized: false, setAuthorized: vi.fn((value) => { session.authorized = value; })};

    return {
        classes,
        session,
        getClass           : (...args) => classes.getClass(...args),
        getCseV1Encryption : () => classes.getInstance('encryption.csev1'),
        getSession         : () => session,
        getServer          : () => ({getId: () => serverId})
    };
}

async function makeKeychain(client, password = PASSWORD) {
    await client.getClass('service.encryption').ready();

    let keychain = client.getClass('keychain.csev1', null, password);
    keychain.update();

    return {keychain, text: keychain.export(), keys: keychain.listKeys()};
}

function useKeychain(client, text, password = PASSWORD) {
    let keychain = client.getClass('keychain.csev1', null, password);
    keychain.import(text);
    client.getCseV1Encryption().setKeychain(keychain);

    return keychain;
}

function fakeCache(text = null) {
    let state = {text};

    return {
        state,
        getKeychain: vi.fn(async () => state.text),
        setKeychain: vi.fn(async (serverId, value) => { state.text = value; })
    };
}

function fakeService(material = null) {
    let state = {material};

    return {
        state,
        getUnlock  : vi.fn(async () => state.material),
        setUnlock  : vi.fn(async (serverId, value) => { state.material = value; }),
        clearUnlock: vi.fn(async () => { state.material = null; }),
        unlockTtl  : () => 3600000
    };
}

async function encryptionRoundtrip(client) {
    let encryption = client.getCseV1Encryption(),
        encrypted  = await encryption.encrypt({...ITEM}, 'password');

    return (await encryption.decrypt({...encrypted}, 'password')).password;
}

describe('canUnlockOffline', () => {
    it('needs a cached keychain', async () => {
        let session = new OfflineSession({cache: fakeCache(), service: fakeService()});

        expect(await session.canUnlockOffline(SERVER_ID)).toBe(false);

        let withKeychain = new OfflineSession({cache: fakeCache('cipher'), service: fakeService()});
        expect(await withKeychain.canUnlockOffline(SERVER_ID)).toBe(true);
    });
});

describe('unlock', () => {
    it('unlocks the cached keychain with the password', async () => {
        let client = realClient(),
            {text, keys} = await makeKeychain(client),
            service = fakeService(),
            session = new OfflineSession({cache: fakeCache(text), service});

        expect(await session.unlock(client, PASSWORD)).toBe(true);
        expect(client.getCseV1Encryption().getKeychain().listKeys()).toEqual(keys);
        expect(client.session.authorized).toBe(true);
        expect(await encryptionRoundtrip(client)).toBe('secret');
    });

    it('keeps a re-keyed copy for the session without touching the user password', async () => {
        let client = realClient(),
            {text, keys} = await makeKeychain(client),
            service = fakeService(),
            session = new OfflineSession({cache: fakeCache(text), service});

        await session.unlock(client, PASSWORD);

        let material = service.state.material;
        expect(material.text).not.toBe(text);
        expect(material.password).not.toBe(PASSWORD);
        expect(service.setUnlock).toHaveBeenCalledWith(SERVER_ID, material, 3600000);

        // The live keychain must still be keyed with the user password, otherwise the next export would be
        // undecryptable.
        let probe = client.getClass('keychain.csev1', null, PASSWORD);
        probe.import(client.getCseV1Encryption().getKeychain().export());
        expect(probe.listKeys()).toEqual(keys);
    });

    it('rejects a wrong password', async () => {
        let client = realClient(),
            {text} = await makeKeychain(client),
            service = fakeService(),
            session = new OfflineSession({cache: fakeCache(text), service});

        expect(await session.unlock(client, 'wrong-password')).toBe(false);
        expect(client.session.authorized).toBe(false);
        expect(client.getCseV1Encryption().getKeychain()).toBe(null);
        expect(service.setUnlock).not.toHaveBeenCalled();
    });

    it('asks for the password when the unlock material expired', async () => {
        let client = realClient(),
            {text} = await makeKeychain(client),
            session = new OfflineSession({cache: fakeCache(text), service: fakeService()});

        expect(await session.unlock(client, null)).toBe(false);
        expect(client.session.authorized).toBe(false);
        expect(await session.unlock(client, PASSWORD)).toBe(true);
    });

    it('unlocks with the stored material and no password', async () => {
        let first = realClient(),
            {text, keys} = await makeKeychain(first),
            cache = fakeCache(text),
            service = fakeService();

        await new OfflineSession({cache, service}).unlock(first, PASSWORD);

        let second = realClient();
        expect(await new OfflineSession({cache, service}).unlock(second, null)).toBe(true);
        expect(second.session.authorized).toBe(true);
        expect(second.getCseV1Encryption().getKeychain().listKeys()).toEqual(keys);
        expect(await encryptionRoundtrip(second)).toBe('secret');
    });

    it('drops material that cannot be imported and falls back to the password', async () => {
        let client = realClient(),
            {text} = await makeKeychain(client),
            service = fakeService({text: 'not-a-keychain', password: 'stale'}),
            session = new OfflineSession({cache: fakeCache(text), service});

        expect(await session.unlock(client, null)).toBe(false);
        expect(service.clearUnlock).toHaveBeenCalledWith(SERVER_ID);

        expect(await session.unlock(client, PASSWORD)).toBe(true);
    });

    it('does not cache a keychain left keyed with the unlock material password', async () => {
        let first = realClient(),
            {text} = await makeKeychain(first),
            cache = fakeCache(text),
            service = fakeService();

        await new OfflineSession({cache, service}).unlock(first, PASSWORD);

        let second = realClient(),
            session = new OfflineSession({cache, service}),
            warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        expect(await session.unlock(second, null)).toBe(true);

        // The manager creates a new session for the cache write, so the guard must follow the live keychain.
        await new OfflineSession({cache, service}).cacheKeychain(second);

        expect(cache.setKeychain).not.toHaveBeenCalled();
        expect(await cache.getKeychain(SERVER_ID)).toBe(text);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    it('caches again after a password unlock replaced the material keychain', async () => {
        let first = realClient(),
            {text} = await makeKeychain(first),
            cache = fakeCache(text),
            service = fakeService(),
            session = new OfflineSession({cache, service});

        await session.unlock(first, PASSWORD);
        await session.unlock(realClient(), null);
        await service.clearUnlock(SERVER_ID);

        let third = realClient();

        expect(await session.unlock(third, PASSWORD)).toBe(true);

        await session.cacheKeychain(third);

        expect(cache.setKeychain).toHaveBeenCalledWith(SERVER_ID, expect.any(String));
    });

    it('reports false when there is no cached keychain', async () => {
        let client = realClient(),
            service = fakeService({text: 'unused', password: 'unused'});

        expect(await new OfflineSession({cache: fakeCache(), service}).unlock(client, null)).toBe(false);
        expect(await new OfflineSession({cache: fakeCache(), service}).unlock(client, PASSWORD)).toBe(false);
        expect(client.session.authorized).toBe(false);
    });

    it('gives up when the client encryption never becomes ready', async () => {
        let client = {
            getCseV1Encryption: () => ({setKeychain: vi.fn()}),
            getSession        : () => ({setAuthorized: vi.fn()}),
            getServer         : () => ({getId: () => SERVER_ID}),
            getClass          : () => ({ready: () => new Promise(() => {})})
        };
        let service = fakeService();

        expect(await new OfflineSession({cache: fakeCache('cipher'), service}).unlock(client, PASSWORD)).toBe(false);
        expect(service.setUnlock).not.toHaveBeenCalled();
    }, 10000);
});

describe('cacheKeychain', () => {
    it('stores a keychain text that opens with the user password', async () => {
        let client = realClient(),
            {text, keys} = await makeKeychain(client),
            cache = fakeCache(),
            service = fakeService({text: 'stale', password: 'stale'});

        useKeychain(client, text);
        await client.getClass('service.encryption').ready();

        await new OfflineSession({cache, service}).cacheKeychain(client);

        let cached = await cache.getKeychain(SERVER_ID);
        let probe  = client.getClass('keychain.csev1', null, PASSWORD);
        probe.import(cached);
        expect(probe.listKeys()).toEqual(keys);
        expect(service.clearUnlock).toHaveBeenCalledWith(SERVER_ID);
    });

    it('does nothing without a keychain', async () => {
        let client = realClient(),
            cache = fakeCache();

        await new OfflineSession({cache, service: fakeService()}).cacheKeychain(client);

        expect(cache.setKeychain).not.toHaveBeenCalled();
    });

    it('waits until the keychain is ready before exporting it', async () => {
        let ready    = null,
            keychain = {
                ready   : () => new Promise((resolve) => { ready = resolve; }),
                export  : vi.fn(() => 'keychain-text'),
                listKeys: () => ['key']
            },
            client = {
                getCseV1Encryption: () => ({getKeychain: () => keychain}),
                getServer        : () => ({getId: () => SERVER_ID})
            },
            cache  = fakeCache();

        let promise = new OfflineSession({cache, service: fakeService()}).cacheKeychain(client);
        await Promise.resolve();

        // The online keychain is imported from a sodium microtask, so an export before readiness would
        // write a keychain without keys.
        expect(keychain.export).not.toHaveBeenCalled();

        ready();
        await promise;

        expect(cache.setKeychain).toHaveBeenCalledWith(SERVER_ID, 'keychain-text');
    });

    it('skips an empty keychain', async () => {
        let client = realClient();
        await client.getClass('service.encryption').ready();

        let empty = client.getClass('keychain.csev1', null, PASSWORD);
        empty.import(empty.export());
        client.getCseV1Encryption().setKeychain(empty);

        let cache = fakeCache(),
            warn  = vi.spyOn(console, 'warn').mockImplementation(() => {});

        await new OfflineSession({cache, service: fakeService()}).cacheKeychain(client);

        expect(empty.listKeys()).toEqual([]);
        expect(cache.setKeychain).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });
});
