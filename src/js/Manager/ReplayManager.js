import {subscribe} from '@js/Event/Events';
import ErrorManager from '@js/Manager/ErrorManager';
import OfflineService from '@js/Offline/OfflineService';
import OfflineDependencies from '@js/Offline/OfflineDependencies';
import ServerRepository from '@js/Repositories/ServerRepository';

class ReplayManager {

    constructor({queue, servers, subscribe: subscribeFn, service} = {}) {
        this._queue = queue;
        this._servers = servers;
        this._subscribe = subscribeFn;
        this._service = service;
    }

    /**
     * Sends the queued changes of every server as soon as the extension is back online or a server was authorized.
     * The queue keeps the records that cannot be sent, so a failed replay is not lost and the next trigger tries again.
     *
     * @return {Promise<void>}
     */
    async init() {
        await this._resolve();

        this._subscribe = this._subscribe ?? subscribe;
        this._service = this._service ?? OfflineService;

        this._subscribe('offline:leave', () => { this.run().catch(ErrorManager.catch); });
        this._subscribe('server:added', () => { this.run().catch(ErrorManager.catch); });
    }

    /**
     * @return {Promise<{sent: Number, failed: Number, conflicts: Number, dead: Number}>}
     */
    async run() {
        await this._resolve();

        let result = {sent: 0, failed: 0, conflicts: 0, dead: 0};

        for(let server of await this._servers()) {
            let partial = await this._queue.replay(server.getId());

            result.sent += partial.sent;
            result.failed += partial.failed;
            result.conflicts += partial.conflicts;
            result.dead += partial.dead ?? 0;
        }

        // Replay bypasses the offline request wrapper, so a fully drained queue is the only proof in this
        // context that the server is reachable and the cached reads can be served from the network again.
        if(result.failed === 0 && result.sent > 0 && typeof this._service?.leaveOffline === 'function') {
            try {
                await this._service.leaveOffline();
            } catch(error) {
                ErrorManager.logError(error);
            }
        }

        return result;
    }

    // The popup triggers a replay through a controller that may be the first caller, so the dependencies
    // are resolved lazily instead of relying on init() having run in this context.
    async _resolve() {
        if(this._queue && this._servers) return;

        let deps = await OfflineDependencies.create();

        this._queue = this._queue ?? deps.queue;
        this._servers = this._servers ?? (async () => ServerRepository.findAll());
    }
}

export {ReplayManager};
export default new ReplayManager();
