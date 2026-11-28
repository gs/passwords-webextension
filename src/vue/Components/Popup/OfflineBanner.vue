<template>
    <div class="offline-banner" v-if="offline">
        <translate class="label" say="OfflineBannerLabel"/>
        <span class="pending" v-if="pending > 0">{{ pending }}</span>
        <translate tag="a" href="#" class="sync" say="OfflineBannerSync" @click.prevent="sync"/>
    </div>
</template>

<script>
    import Translate from '@vue/Components/Translate';
    import MessageService from '@js/Services/MessageService';
    import SystemService from '@js/Services/SystemService';
    import ToastService from '@js/Services/ToastService';
    import OfflineService from '@js/Offline/OfflineService';
    import ErrorManager from '@js/Manager/ErrorManager';

    export default {
        components: {Translate},

        data() {
            return {
                offline: false,
                pending: 0,
                syncing: false
            };
        },

        async mounted() {
            // The popup never talks to a server itself, so both the state and the queue count come from the
            // background, and later changes arrive over the session storage broadcast.
            OfflineService.watchRemoteState(
                SystemService.getBrowserApi().storage?.session,
                (offline) => { this.applyState(offline); }
            );

            await this.refresh();
        },

        methods: {
            applyState(offline) {
                this.offline = offline === true;

                if(this.offline) {
                    this.refresh();
                } else {
                    this.pending = 0;
                }
            },
            async refresh() {
                try {
                    let reply = await MessageService.send('offline.status.get'),
                        status = reply.getPayload();

                    this.offline = status.offline === true;
                    this.pending = status.pending ?? 0;
                } catch(error) {
                    ErrorManager.logError(error);
                }
            },
            async sync() {
                if(this.syncing) return;

                this.syncing = true;

                try {
                    let reply = await MessageService.send('offline.sync'),
                        result = reply.getPayload();

                    // The queue keeps the records that could not be sent, so a failed sync is retried on the
                    // next trigger instead of losing the changes.
                    if(!result.success) {
                        ToastService
                            .error('ServerNetworkError')
                            .catch(ErrorManager.catch);
                    }
                } catch(error) {
                    ErrorManager.logError(error);
                } finally {
                    this.syncing = false;
                }

                await this.refresh();
            }
        }
    };
</script>

<style lang="scss">
    .offline-banner {
        display          : flex;
        align-items      : center;
        height           : var(--offline-banner-height, 1.75rem);
        padding          : 0 .5rem;
        font-size        : .8rem;
        background-color : var(--warning-bg-color);
        color            : var(--warning-fg-color);

        .label {
            flex          : 1 1 auto;
            overflow      : hidden;
            white-space   : nowrap;
            text-overflow : ellipsis;
        }

        .pending {
            flex             : 0 0 auto;
            min-width        : 1.1rem;
            margin           : 0 .5rem;
            padding          : .1rem .25rem;
            border-radius    : var(--element-border-radius);
            background-color : var(--warning-hv-color);
            text-align       : center;
        }

        .sync {
            flex            : 0 0 auto;
            color           : inherit;
            text-decoration : underline;
            cursor          : pointer;

            &:hover {
                text-decoration : none;
            }
        }
    }
</style>
