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
        let result = await this._resolve(message.getPayload());

        reply.setType('offline.conflicts.resolved')
             .setPayload({success: result.success !== false, resolved: result.resolved === true});
    }

    async _resolve({serverId, itemType, itemId, action} = {}) {
        try {
            let {resolverFor} = await OfflineDependencies.create(),
                resolver = resolverFor(serverId);

            if(ACTIONS.includes(action)) return await resolver[action](serverId, itemType, itemId);
            if(POLICIES.includes(action)) return await resolver.resolve(serverId, itemType, itemId, action);

            return {success: false, resolved: false, message: `Unknown action ${action}`};
        } catch(error) {
            // The options page renders the answer it asked for, so a failing resolution is reported here
            // instead of rejecting: the conflict stays listed and the user can pick another action.
            ErrorManager.logError(error);

            return {success: false, resolved: false, message: error.message};
        }
    }
}
