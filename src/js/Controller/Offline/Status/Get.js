import AbstractController from '@js/Controller/AbstractController';
import OfflineDependencies from '@js/Offline/OfflineDependencies';
import OfflineService from '@js/Offline/OfflineService';
import ServerRepository from '@js/Repositories/ServerRepository';
import ErrorManager from '@js/Manager/ErrorManager';

export default class Get extends AbstractController {

    /**
     * Answers the offline state and the number of changes waiting to be sent. The popup has no server
     * repository of its own, so the queue is counted in the context that queued the writes.
     *
     * @param {Message} message
     * @param {Message} reply
     */
    async execute(message, reply) {
        reply.setType('offline.status').setPayload(await this._getStatus());
    }

    /**
     * @return {Promise<{offline: Boolean, pending: Number}>}
     * @private
     */
    async _getStatus() {
        let offline = OfflineService.offline;

        try {
            let {queue} = await OfflineDependencies.create(),
                servers = await ServerRepository.findAll(),
                counts = await Promise.all(servers.map((server) => queue.pendingCount(server.getId())));

            return {offline, pending: counts.reduce((total, count) => total + count, 0)};
        } catch(error) {
            // A missing cache means nothing can be queued, so the banner stays usable instead of failing.
            ErrorManager.logError(error);

            return {offline, pending: 0};
        }
    }
}
