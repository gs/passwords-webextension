// libsodium is initialised lazily inside the client library. A wait that never settles would stall the
// authorisation queue, so every readiness wait gives up instead of hanging.
const READY_TIMEOUT = 2000;

// Keychains imported from the unlock material stay keyed with the throwaway session password for their whole
// lifetime. They are tracked by object identity because the manager creates one OfflineSession per call while
// the client keeps the same live keychain.
const materialKeychains = new WeakSet();

function randomPassword() {
    let bytes = crypto.getRandomValues(new Uint8Array(32));

    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

class OfflineSession {

    /**
     *
     * @param {VaultCache} cache
     * @param {OfflineService} service
     */
    constructor({cache, service}) {
        this._cache = cache;
        this._service = service;
    }

    /**
     *
     * @param {String} serverId
     * @return {Promise<Boolean>}
     */
    async canUnlockOffline(serverId) {
        return (await this._cache.getKeychain(serverId)) !== null;
    }

    /**
     * Unlocks the cached keychain of the server, either with a password or with the unlock material that a
     * previous password unlock stored for the current session.
     *
     * @param {PasswordsClient} client
     * @param {(String|null)} password
     * @return {Promise<Boolean>}
     */
    async unlock(client, password = null) {
        let serverId = client.getServer().getId(),
            text     = await this._cache.getKeychain(serverId);

        if(text === null) return false;

        let material = await this._service.getUnlock(serverId) ?? null,
            keychain = null;

        if(material !== null) {
            keychain = await this._import(client, material.text, material.password);
            // Material that no longer imports is worthless; dropping it makes the next attempt ask for the
            // password instead of retrying the same broken copy forever.
            if(keychain === null) await this._service.clearUnlock(serverId);
            else materialKeychains.add(keychain);
        }

        if(keychain === null && password !== null && password !== '') {
            keychain = await this._import(client, text, password);
            if(keychain !== null && !await this._storeUnlock(serverId, keychain, password)) return false;
        }

        if(keychain === null) return false;

        let encryption = client.getCseV1Encryption();
        encryption.setKeychain(keychain);

        if(!await this._within(() => encryption.ready())) return false;

        client.getSession().setAuthorized(true);

        return true;
    }

    /**
     * Stores the keychain of an authorised client, so the vault can be unlocked without the server later.
     *
     * @param {PasswordsClient} client
     * @param {(String|null)} password not used: the client re-encrypts the keychain with the password it was
     *                                      imported with, so `export()` needs no password from the caller
     * @return {Promise<void>}
     */
    async cacheKeychain(client, password = null) {
        let keychain = client.getCseV1Encryption().getKeychain();

        if(keychain === null) return;

        // The online keychain imports its text from a sodium microtask. Exporting before that import
        // finished would cache a keychain without keys, so wait for the keychain instead of the encryption
        // service, which is ready before the import runs.
        if(!await this._within(() => keychain.ready())) return;

        let serverId = client.getServer().getId();

        if(materialKeychains.has(keychain)) {
            console.warn('Skipped caching a keychain unlocked with the session password', serverId);

            return;
        }

        if(keychain.listKeys().length === 0) {
            console.warn('Skipped caching an empty keychain', serverId);

            return;
        }

        await this._cache.setKeychain(serverId, keychain.export());

        // A freshly cached keychain supersedes any unlock shortcut: after a new authorisation the keychain
        // may hold keys that the stored copy does not know, and restoring it would hide the newest items.
        await this._service.clearUnlock(serverId);
    }

    /**
     * The client library imports keychains from its own sodium scheduler, which turns a wrong password into
     * an unhandled rejection and a keychain that never becomes ready. Importing synchronously once sodium is
     * up gives a deterministic answer: a wrong password throws and the caller gets null.
     *
     * @param {PasswordsClient} client
     * @param {(String|null)} text
     * @param {(String|null)} password
     * @return {Promise<(CSEv1Keychain|null)>}
     * @private
     */
    async _import(client, text, password) {
        if(!await this._within(() => client.getClass('service.encryption').ready())) return null;

        try {
            let keychain = client.getClass('keychain.csev1', null, password);
            keychain.import(text);

            return keychain;
        } catch(e) {
            return null;
        }
    }

    /**
     * Keeps a copy of the unlocked keychain that can be imported without the user password for one unlock
     * TTL. The keychain is re-keyed to a throwaway session password for the export and re-keyed back in
     * `finally`: a keychain left under a password nobody knows could never produce a usable keychain text
     * again, so that case drops the unlock material and refuses the unlock.
     *
     * @param {String} serverId
     * @param {CSEv1Keychain} keychain
     * @param {String} password
     * @return {Promise<Boolean>}
     * @private
     */
    async _storeUnlock(serverId, keychain, password) {
        let sessionPassword = randomPassword(),
            text            = null,
            restored        = false;

        try {
            keychain.setPassword(sessionPassword);
            text = keychain.export();
        } catch(e) {
            // A failed export only costs the unlock shortcut; the imported keychain itself is intact.
            text = null;
        } finally {
            try {
                keychain.setPassword(password);
                restored = true;
            } catch(e) {}
        }

        if(!restored) {
            await this._service.clearUnlock(serverId);

            return false;
        }

        if(text === null) return true;

        try {
            await this._service.setUnlock(serverId, {text, password: sessionPassword}, this._service.unlockTtl());
        } catch(e) {
            // Losing the shortcut only costs the user another password prompt.
        }

        return true;
    }

    /**
     * libsodium is initialised lazily inside the client library and the encryption turns ready from a
     * microtask, so both waits are bounded: a wait that never settles would stall the authorisation queue.
     *
     * @param {Function} callback
     * @return {Promise<Boolean>}
     * @private
     */
    async _within(callback) {
        let timer   = null,
            timeout = new Promise((resolve) => {
                timer = setTimeout(() => resolve(false), READY_TIMEOUT);
            });

        try {
            return await Promise.race([Promise.resolve().then(callback).then(() => true), timeout]);
        } catch(e) {
            return false;
        } finally {
            clearTimeout(timer);
        }
    }
}

export {OfflineSession};
export default OfflineSession;
