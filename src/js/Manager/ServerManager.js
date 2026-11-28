import ServerRepository from '@js/Repositories/ServerRepository';
import QueueService from '@js/Services/QueueService';
import AuthorisationItem from '@js/Models/Queue/AuthorisationItem';
import OfflineDependencies from '@js/Offline/OfflineDependencies';
import OfflineService from '@js/Offline/OfflineService';
import OfflineSession from '@js/Offline/OfflineSession';
import ErrorManager from '@js/Manager/ErrorManager';
import ApiRepository from '@js/Repositories/ApiRepository';
import BooleanState from 'passwords-client/boolean-state';
import SettingsService from '@js/Services/SettingsService';
import SessionAuthorizationHelper from '@js/Helper/SessionAuthorizationHelper';
import ServerRequirementCheck from '@js/Helper/ServerRequirementCheck';
import {emitAsync, subscribe} from "@js/Event/Events";
import ToastService from "@js/Services/ToastService";

class ServerManager {

    /**
     * @returns {BooleanState}
     */
    get isAuthorized() {
        return this._authState;
    }

    /**
     *
     */
    constructor() {
        /** @type {(FeedbackQueue|null)} **/
        this._authQueue = null;
        this._authState = new BooleanState(true);
        this._servers = {};
        subscribe('servers:sync', (d) => {this._syncServers(d);});
    }

    /**
     *
     * @returns {Promise<void>}
     */
    async init() {
        this._authQueue = QueueService.getFeedbackQueue('authorisation', null, AuthorisationItem);
        this._loadServers()
            .catch((e) => {
                ErrorManager.logError(e);
                ToastService.error(['ServerManagerLoadError', e.message]);
            });
    }

    /**
     *
     * @returns {Promise<void>}
     * @private
     */
    async _loadServers() {
        let servers  = ServerRepository.findAll(),
            promises = [];

        for(let server of servers) {
            if(server.getEnabled()) promises.push(this.addServer(server));
        }

        await Promise.all(promises);
    }

    /**
     *
     * @param {Server} server
     * @returns {Promise<void>}
     */
    async addServer(server) {
        let serverId    = server.getId(),
            api         = await ApiRepository.findById(serverId),
            authHelper  = new SessionAuthorizationHelper(api, this._authQueue),
            checkHelper = new ServerRequirementCheck(api);

        server.setStatus(server.STATUS_UNAUTHORIZED);
        if(!await checkHelper.check(true)) {
            await this._addOfflineServer(server, api);
            return;
        }
        try {
            let result = await authHelper.authorize();
            this._authState.set(!this._authQueue.hasItems());
            if(!result) {
                await this._addOfflineServer(server, api);
                return;
            }
        } catch(e) {
            this._authState.set(!this._authQueue.hasItems());
            return;
        }

        await this._cacheKeychain(api);

        this._servers[serverId] = server;
        let setting = await SettingsService.get('server.default');
        if(setting.getValue() === null) {
            setting.setValue(serverId);
            await SettingsService.set(setting);
        } else if(setting.getValue() === serverId) {
            await SettingsService.reload();
        }

        await emitAsync('server:added', server);
    }

    /**
     * The requirement check and the session authorization both need the server, so offline the client never
     * gets a session and the cached keychain is the only way to unlock the vault.
     *
     * @param {Server} server
     * @param {PasswordsClient} api
     * @returns {Promise<void>}
     * @private
     */
    async _addOfflineServer(server, api) {
        try {
            if(!OfflineService.offline || api.isAuthorized()) return;

            let serverId = server.getId();

            // A second prompt for the same server would race the first one for the queue and the session.
            if(this._authQueue.getItems().some((item) => item.getServerId() === serverId)) return;

            let session = await this._offlineSession();

            if(!await session.canUnlockOffline(serverId)) return;

            // The unlock material of a previous prompt is valid for one hour, so a restart inside that
            // window does not have to ask again.
            if(await session.unlock(api, null)) {
                await this.registerOfflineServer(server);
                return;
            }

            // Mirrors SessionAuthorizationHelper: the vault is not usable until the queued item is answered.
            this._authState.set(false);
            let item = this._makeOfflineAuthItem(server);

            while(true) {
                await this._authQueue.push(item);

                if(item.getCancelled() || !item.getPassword()) return;

                let unlocked = false;
                try {
                    unlocked = await session.unlock(api, item.getPassword());
                } catch(e) {
                    ErrorManager.logError(e);
                }

                if(unlocked) {
                    await this.registerOfflineServer(server);
                    return;
                }

                // Re-arming the answered item makes the popup show the failed attempt and ask again.
                item.setAccepted(false).setFeedback('AuthorizationFailedText');
            }
        } catch(e) {
            // A rejected queue item or an unavailable IndexedDB must not surface as a server load error.
            this._authState.set(!this._authQueue.hasItems());
            ErrorManager.logError(e);
        }
    }

    /**
     * Registers a server whose vault was unlocked from the cached keychain. The default server setting is
     * left alone: assigning it needs a reachable server. Task 12 calls this after an offline password
     * prompt in another context.
     *
     * @param {Server} server
     * @returns {Promise<void>}
     */
    async registerOfflineServer(server) {
        let serverId = server.getId();
        if(this._servers.hasOwnProperty(serverId)) return;

        server.setStatus(server.STATUS_AUTHORIZED);
        this._servers[serverId] = server;
        this._authState.set(!this._authQueue.hasItems());

        await emitAsync('server:added', server);
    }

    /**
     * Keeps the cached keychain current, so the vault stays unlockable without the server.
     *
     * @param {PasswordsClient} api
     * @returns {Promise<void>}
     * @private
     */
    async _cacheKeychain(api) {
        try {
            let session = await this._offlineSession();
            await session.cacheKeychain(api);
        } catch(e) {
            ErrorManager.logError(e);
        }
    }

    /**
     *
     * @returns {Promise<OfflineSession>}
     * @private
     */
    async _offlineSession() {
        let {cache} = await OfflineDependencies.create();

        return new OfflineSession({cache, service: OfflineService});
    }

    /**
     *
     * @param {Server} server
     * @returns {AuthorisationItem}
     * @private
     */
    _makeOfflineAuthItem(server) {
        let item = new AuthorisationItem();

        return item.setTask(
            {
                server   : server.getId(),
                label    : server.getLabel(),
                password : true,
                offline  : true,
                token    : false,
                providers: []
            }
        );
    }

    /**
     *
     * @param {Server} server
     * @returns {Promise<void>}
     */
    async removeServer(server) {
        let serverId = server.getId();
        this._removeAuthItems(serverId);

        try {
            let api = await ApiRepository.findById(serverId);
            await ApiRepository.delete(api);
        } catch(e) {}

        if(!this._servers.hasOwnProperty(serverId)) return;
        await emitAsync('server:removed', server);
        delete this._servers[serverId];
    }

    /**
     *
     * @param {Server} server
     * @returns {Promise<void>}
     */
    async reloadServer(server) {
        await this.removeServer(server);
        await this.addServer(server);
    }

    /**
     *
     * @param {Server} server
     * @returns {Promise<void>}
     */
    async restartSession(server) {
        if(server.getStatus() === server.STATUS_UNAUTHORIZED) {
            return;
        }

        await this.removeServer(server);
        let api = await ApiRepository.findById(server.getId());
        api.renewSession();
        await this.addServer(server);
    }

    /**
     *
     * @param {Server} server
     * @returns {Promise<void>}
     */
    async deleteServer(server) {
        await this.removeServer(server);
        await this._purgeOfflineData(server.getId());

        let serverId = server.getId(),
            api      = await ApiRepository.findById(serverId);

        await ApiRepository.delete(api);
        await ServerRepository.delete(server);

        let setting = await SettingsService.get('server.default');
        if(setting.getValue() === serverId) {
            let api = await this._findDefaultApi();
            if(api !== null) {
                setting.setValue(api.getServer().getId());
                await SettingsService.set(setting);
            } else {
                await SettingsService.reset(setting);
            }
        }

        await emitAsync('server:deleted', server);
    }

    /**
     *
     * @return {Promise<PasswordsClient>}
     */
    async getDefaultApi() {
        try {
            let defaultId = await SettingsService.getValue('server.default');

            return await ApiRepository.findById(defaultId);
        } catch(e) {
            ErrorManager.logError(e);
        }

        let api = await this._findDefaultApi();
        if(api !== null) {
            await SettingsService.set('server.default', api.getServer().getId());

            return api;
        }

        // @TODO use custom error here
        throw new Error('No default configured');
    }

    /**
     * Drops the offline copy of a server that is gone. Reloading a server keeps its cache: that copy is
     * what still opens the vault while the server is unreachable.
     *
     * @param {String} serverId
     * @returns {Promise<void>}
     * @private
     */
    async _purgeOfflineData(serverId) {
        try {
            let deps = await OfflineDependencies.create();

            await deps.cache.purgeServer(serverId);
            await OfflineService.clearUnlock(serverId);
        } catch(e) {
            ErrorManager.logError(e);
        }
    }

    /**
     *
     * @param {String} serverId
     * @private
     */
    _removeAuthItems(serverId) {
        if(!this._authQueue) return;
        /** @type {AuthorisationItem[]} **/
        let items = this._authQueue.getItems();

        for(let item of items) {
            if(item.getServerId() === serverId) {
                this._authQueue.remove(item);
            }
        }
    }

    /**
     *
     * @return {Promise<PasswordsClient|null>}
     * @private
     */
    async _findDefaultApi() {
        let all = await ApiRepository.findAll();
        if(all.length > 0) {
            return all.pop();
        }

        return null;
    }

    /**
     *
     * @param d
     * @returns {void}
     * @private
     */
    _syncServers(d) {
        let promises = [];
        for(let server of d) {
            promises.push(this.reloadServer(server));
        }

        Promise.all(promises)
               .catch(ErrorManager.catch)
               .then(() => {
                   console.log('Reloaded servers after browser sync', d);
               });
    }
}

export default new ServerManager();