import AbstractController from '@js/Controller/AbstractController';
import ReplayManager from '@js/Manager/ReplayManager';
import ErrorManager from '@js/Manager/ErrorManager';

export default class Sync extends AbstractController {

    /**
     * Sends the queued changes on request of the popup banner. The popup cannot replay on its own: the
     * api clients live in the background context.
     *
     * @param {Message} message
     * @param {Message} reply
     */
    async execute(message, reply) {
        try {
            let {sent, failed, conflicts, dead} = await ReplayManager.run();

            reply.setType('offline.sync')
                 .setPayload({success: true, sent, failed, conflicts, dead});
        } catch(error) {
            // The button sits in the popup footer, so a failing replay answers instead of rejecting: the
            // records stay queued and the next trigger tries again.
            ErrorManager.logError(error);

            reply.setType('offline.sync')
                 .setPayload({success: false, message: error.message});
        }
    }
}
