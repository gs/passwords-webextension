import ServerRepository from '@js/Repositories/ServerRepository';
import ErrorManager from '@js/Manager/ErrorManager';
import {HttpError, UnauthorizedError} from 'passwords-client/errors';
import ToastService from '@js/Services/ToastService';
import SystemService from '@js/Services/SystemService';
import ServerManager from "@js/Manager/ServerManager";
import ApiRepository from "@js/Repositories/ApiRepository";
import OfflineService from '@js/Offline/OfflineService';

export default class ConnectionErrorHelper {

    /**
     *
     * @param {Error} error
     * @param {Server} server
     * @return {Promise<void>}
     */
    async processError(error, server) {
        ErrorManager.logError(error);
        let title   = ['ServerConnectionErrorTitle', server.getLabel()],
            tags    = [server.getId(), 'server-error'],
            message = 'ServerUnknownError';

        if(error instanceof UnauthorizedError) {
            try {
                await this._disableServer(server);

                ToastService.create({message: 'ServerCredentialsRejected', title, tags, ttl: 0, type: 'error'})
                            .then((c) => {
                                if(c) SystemService.getBrowserApi().runtime.openOptionsPage();
                            })
                            .catch(ErrorManager.catch);
            } catch(e) {
                ErrorManager.logError(e);
            }
            return;
        } else if(error instanceof HttpError) {
            message = ['ServerHttpError', error.message];
        } else if(error instanceof TypeError && (error.message.substr(0, 12) === 'NetworkError' || error.message === 'Failed to fetch')) {
            OfflineService.enterOffline('network');

            let offlineTitle = ['ServerOfflineTitle', server.getLabel()],
                options      = {reload: 'ServerOfflineReload'};

            ToastService.create({message: 'ServerNetworkErrorOffline', title: offlineTitle, tags, options, default: true, ttl: 0, type: 'warning'})
                        .then((c) => {
                            if(c) this._reloadServer(server.getId()).catch(ErrorManager.catch);
                        })
                        .catch(ErrorManager.catch);

            return;
        } else if(error instanceof Error) {
            message = ['ServerGenericError', error.message];
        }

        ToastService.create({message, title, tags, ttl: 5, type: 'error'}).catch(ErrorManager.catch);
    }

    /**
     * @param {Server} server
     * @return {Promise<void>}
     * @private
     */
    async _disableServer(server) {
        let api = await ApiRepository.findById(server.getId());
        api.getSession().setAuthorized(false);
        api.renewSession();

        server.setEnabled(false);
        server.setStatus(server.STATUS_DISABLED);
        await ServerRepository.update(server);
    }

    /**
     * @param {String} serverId
     * @return {Promise<void>}
     * @private
     */
    async _reloadServer(serverId) {
        try {
            let server = await ServerRepository.findById(serverId);
            await ServerManager.reloadServer(server);
        } catch(e) {
            ErrorManager.logError(e);
        }
    }
}