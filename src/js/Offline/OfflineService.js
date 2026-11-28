import {emit} from '@js/Event/Events';

const UNLOCK_TTL = 3600000;
const UNLOCK_PREFIX = 'offline.unlock.';
const STATE_KEY = 'offline.state';

class OfflineService {

    constructor({storage = null, now = () => Date.now(), emitEvent = emit} = {}) {
        this._storage = storage;
        this._now = now;
        this._emit = emitEvent;
        this._offline = false;
        this._reason = null;
        this._watching = false;
        this._memory = new Map();
    }

    configure({storage = null, now = null, emitEvent = null} = {}) {
        if(storage !== null) this._storage = storage;
        if(now !== null) this._now = now;
        if(emitEvent !== null) this._emit = emitEvent;

        return this;
    }

    get offline() {
        return this._offline;
    }

    get reason() {
        return this._reason;
    }

    async enterOffline(reason = 'unknown') {
        if(this._offline) return;

        this._offline = true;
        this._reason = reason;
        await this._writeState();
        this._emit('offline:enter', {reason});
    }

    async leaveOffline() {
        if(!this._offline) return;

        this._offline = false;
        this._reason = null;
        await this._writeState();
        this._emit('offline:leave');
    }

    /**
     * Takes over the state another context stored. Every context runs its own instance of this service, so
     * without this a popup would keep showing cached data after the background reached the server again.
     *
     * @param {(Object|null)} state
     */
    applyRemoteState(state) {
        if(!state) return;

        let wasOffline = this._offline;
        this._offline = state.offline === true;
        this._reason = state.reason ?? null;

        if(wasOffline !== this._offline) {
            this._emit(this._offline ? 'offline:enter' : 'offline:leave', {reason: this._reason, remote: true});
        }
    }

    /**
     * Follows the state the other contexts publish. The session storage area broadcasts changes to every
     * extension context, which is what lets a popup show the network loss the background detected and
     * lets the background replay the changes a content script queued.
     *
     * @param {(Object|null)} area The session storage area of the current context
     * @param {(Function|null)} onChange Called with the offline flag after every published change
     */
    watchRemoteState(area, onChange = null) {
        if(this._watching || !area?.onChanged) return;

        this._watching = true;

        try {
            area.onChanged.addListener((changes) => {
                if(!changes[STATE_KEY]) return;

                this.applyRemoteState(changes[STATE_KEY].newValue);
                if(onChange) onChange(this._offline);
            });
        } catch(error) {
            // A content script may not read the session area; the context then keeps its own view instead.
            console.warn('Offline state sync unavailable', error);
        }
    }

    /**
     * @return {Promise<Boolean>}
     */
    async loadState() {
        try {
            this.applyRemoteState(await this._getItem(STATE_KEY));
        } catch(error) {
            console.warn('Offline state could not be read', error);
        }

        return this._offline;
    }

    // The state write is best effort: it only synchronises contexts, and a missing session storage area
    // (content scripts, older platforms) must not turn the offline switch into a failed request.
    async _writeState() {
        try {
            await this._setItem(STATE_KEY, {offline: this._offline, reason: this._reason});
        } catch(error) {
            console.warn('Offline state could not be stored', error);
        }
    }

    unlockTtl() {
        return UNLOCK_TTL;
    }

    async setUnlock(serverId, keys, ttlMs = UNLOCK_TTL) {
        await this._setItem(
            UNLOCK_PREFIX + serverId,
            {keys, expires: this._now() + ttlMs}
        );
    }

    async getUnlock(serverId) {
        let value = await this._getItem(UNLOCK_PREFIX + serverId);
        if(value === null) return null;

        if(value.expires <= this._now()) {
            await this.clearUnlock(serverId);
            return null;
        }

        return value.keys;
    }

    async clearUnlock(serverId) {
        await this._removeItem(UNLOCK_PREFIX + serverId);
    }

    async _getItem(key) {
        if(this._storage !== null) return await this._storage.get(key);
        return this._memory.get(key) ?? null;
    }

    async _setItem(key, value) {
        if(this._storage !== null) return await this._storage.set(key, value);
        this._memory.set(key, value);
    }

    async _removeItem(key) {
        if(this._storage !== null) return await this._storage.remove(key);
        this._memory.delete(key);
    }
}

export default new OfflineService();
export {OfflineService, STATE_KEY};
