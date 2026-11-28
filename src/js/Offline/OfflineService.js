import {emit} from '@js/Event/Events';

const UNLOCK_TTL = 3600000;
const UNLOCK_PREFIX = 'offline.unlock.';

class OfflineService {

    constructor({storage = null, now = () => Date.now(), emitEvent = emit} = {}) {
        this._storage = storage;
        this._now = now;
        this._emit = emitEvent;
        this._offline = false;
        this._reason = null;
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

    enterOffline(reason = 'unknown') {
        if(this._offline) return;

        this._offline = true;
        this._reason = reason;
        this._emit('offline:enter', {reason});
    }

    leaveOffline() {
        if(!this._offline) return;

        this._offline = false;
        this._reason = null;
        this._emit('offline:leave');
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
export {OfflineService};
