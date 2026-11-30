import AbstractController from '@js/Controller/AbstractController';
import OfflineDependencies from '@js/Offline/OfflineDependencies';
import ErrorManager from '@js/Manager/ErrorManager';

const POLICIES = ['keep-local', 'keep-server', 'duplicate'];
const ACTIONS = ['retry', 'discard'];

export default class Resolve extends AbstractController {

    /**
     * Applies the user's choice for one conflict. Policies need the server version, dead-letter actions do not.
     *
     * @param {Message} message
     * @param {Message} reply
     */
    async execute(message, reply) {
        let result;

        try {
            result = await this._resolve(message.getPayload());
        } catch(error) {
            // The caller waits for a reply, so every throw is answered here instead of rejecting: the conflict
            // stays listed and the user can pick another action.
            ErrorManager.logError(error);
            result = {success: false, resolved: false, message: error.message};
        }

        reply.setType('offline.conflicts.resolved').setPayload({
            success : result.success !== false,
            resolved: result.resolved === true,
            message : result.message ?? null
        });
    }

    async _resolve(payload) {
        try {
            let {serverId, itemType, itemId, action} = payload ?? {};

            if(![serverId, itemType, itemId].every((value) => typeof value === 'string' && value.length > 0)) {
                return {success: false, resolved: false, message: 'Invalid conflict payload'};
            }

            let {resolverFor} = await OfflineDependencies.create(),
                resolver = resolverFor(serverId);

            if(ACTIONS.includes(action)) {
                let result = await resolver[action](serverId, itemType, itemId);

                // A retried record is pending again, but nothing else would send it before the next network
                // transition, so the replay is triggered here and its failure never changes the answer.
                if(action === 'retry' && result?.resolved === true) {
                    try {
                        let {default: ReplayManager} = await import('@js/Manager/ReplayManager');

                        await ReplayManager.run();
                    } catch(error) {
                        ErrorManager.logError(error);
                    }
                }

                return result;
            }

            if(POLICIES.includes(action)) return await resolver.resolve(serverId, itemType, itemId, action);

            return {success: false, resolved: false, message: `Unknown action ${action}`};
        } catch(error) {
            ErrorManager.logError(error);

            return {success: false, resolved: false, message: error.message};
        }
    }
}
