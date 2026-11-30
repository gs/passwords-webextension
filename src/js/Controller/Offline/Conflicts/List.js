import AbstractController from '@js/Controller/AbstractController';
import OfflineDependencies from '@js/Offline/OfflineDependencies';
import ServerRepository from '@js/Repositories/ServerRepository';
import ErrorManager from '@js/Manager/ErrorManager';

const OPERATION_RE = /^1\.0\/(?:password|folder|tag)\/(create|update|delete|restore)$/;

export default class List extends AbstractController {

    /**
     * Lists unresolved offline writes. The options page has no resolver of its own, so the store is read here.
     *
     * @param {Message} message
     * @param {Message} reply
     */
    async execute(message, reply) {
        reply.setType('offline.conflicts').setPayload({conflicts: await this._getConflicts()});
    }

    async _getConflicts() {
        try {
            let {resolverFor, cache} = await OfflineDependencies.create(),
                servers = await ServerRepository.findAll(),
                lists = await Promise.all(servers.map((server) => this._forServer(resolverFor, cache, server)));

            return lists.flat().sort((a, b) => a.detectedAt - b.detectedAt);
        } catch(error) {
            ErrorManager.logError(error);

            return [];
        }
    }

    async _forServer(resolverFor, cache, server) {
        let serverId = server.getId(),
            conflicts = await resolverFor(serverId).list(serverId);

        return await Promise.all(conflicts.map(async(conflict) => {
            let match = OPERATION_RE.exec(conflict.path ?? '');

            return {
                serverId,
                serverLabel: server.getLabel(),
                itemType   : conflict.itemType,
                itemId     : conflict.itemId,
                label      : conflict.local?.label ?? (await cache.getRecord(conflict.itemType, serverId, conflict.itemId))?.data?.label ?? conflict.itemId,
                operation  : match === null ? null : match[1],
                dead       : conflict.dead === true,
                detectedAt : conflict.detectedAt ?? 0
            };
        }));
    }
}
