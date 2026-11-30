<template>
    <div class="offline-conflicts">
        <translate tag="p" class="empty" say="OfflineConflictsEmpty" v-if="loaded && conflicts.length === 0"/>

        <div class="conflict" v-for="conflict in conflicts" :key="key(conflict)">
            <div class="info">
                <span class="label">{{ conflict.label }}</span>
                <span class="meta">{{ meta(conflict) }}</span>
                <translate class="dead" say="OfflineConflictDeadHint" v-if="conflict.dead"/>
                <span class="error" v-if="errors[key(conflict)]">{{ errors[key(conflict)] }}</span>
            </div>

            <div class="actions">
                <template v-if="conflict.dead">
                    <button-field variant="secondary" value="OfflineConflictRetry" :disabled="isPending(conflict)"
                                  @click="apply(conflict, 'retry')"/>
                    <button-field variant="secondary" class="danger" value="OfflineConflictDiscard" :disabled="isPending(conflict)"
                                  @click="apply(conflict, 'discard')"/>
                </template>
                <template v-else>
                    <button-field variant="secondary" value="OfflineConflictKeepLocal" :disabled="isPending(conflict)"
                                  @click="apply(conflict, 'keep-local')"/>
                    <button-field variant="secondary" value="OfflineConflictKeepServer" :disabled="isPending(conflict)"
                                  @click="apply(conflict, 'keep-server')"/>
                    <button-field variant="secondary" value="OfflineConflictDuplicate" :disabled="isPending(conflict)"
                                  @click="apply(conflict, 'duplicate')"/>
                </template>
            </div>
        </div>
    </div>
</template>

<script>
    import MessageService from '@js/Services/MessageService';
    import ToastService from '@js/Services/ToastService';
    import Translate from '@vue/Components/Translate';
    import ButtonField from '@vue/Components/Form/ButtonField';

    export default {
        components: {ButtonField, Translate},
        data() {
            return {
                loaded   : false,
                conflicts: [],
                pending  : [],
                errors   : {}
            };
        },
        mounted() {
            this.refresh();
        },
        methods: {
            key(conflict) {
                return `${conflict.serverId}/${conflict.itemType}/${conflict.itemId}`;
            },
            meta(conflict) {
                return [conflict.serverLabel, conflict.itemType, conflict.operation].filter((part) => part).join(' · ');
            },
            isPending(conflict) {
                return this.pending.includes(this.key(conflict));
            },
            async refresh() {
                try {
                    let message = await MessageService.send({type: 'offline.conflicts.list'}),
                        conflicts = message?.getPayload()?.conflicts ?? [];

                    this.conflicts = conflicts;
                    this.loaded = true;
                    this.pruneErrors(conflicts);
                } catch(e) {
                    console.error(e);
                }
            },
            async apply(conflict, action) {
                let key = this.key(conflict);

                if(this.isPending(conflict)) return;

                // Discarding removes the rejected write and the cached item for good, so it is confirmed first.
                if(action === 'discard' && !await this.confirmDiscard()) return;

                this.pending.push(key);
                this.$delete(this.errors, key);

                try {
                    let message = await MessageService.send({
                        type   : 'offline.conflicts.resolve',
                        payload: {
                            serverId: conflict.serverId,
                            itemType: conflict.itemType,
                            itemId  : conflict.itemId,
                            action
                        }
                    });

                    // success only means the controller answered, so the row is kept unless the action was applied.
                    let result = message?.getPayload() ?? {};
                    if(result.resolved !== true && result.message) {
                        this.$set(this.errors, key, result.message);
                    }
                } catch(e) {
                    console.error(e);
                } finally {
                    this.pending = this.pending.filter((entry) => entry !== key);
                }

                await this.refresh();
            },
            async confirmDiscard() {
                let confirm = await ToastService.create(
                    {
                        type     : 'info',
                        title    : null,
                        message  : 'OfflineConflictDiscardConfirm',
                        closeable: false,
                        ttl      : 0,
                        options  : {yes: 'ButtonYes', no: 'ButtonNo'},
                        modal    : true
                    }
                );

                return confirm === 'yes';
            },
            pruneErrors(conflicts) {
                let keys = conflicts.map((conflict) => this.key(conflict));

                for(let key of Object.keys(this.errors)) {
                    if(!keys.includes(key)) this.$delete(this.errors, key);
                }
            }
        }
    };
</script>

<style lang="scss">
.offline-conflicts {
    padding : 0.5rem 1rem;

    .empty {
        opacity : 0.7;
    }

    .conflict {
        display         : flex;
        justify-content : space-between;
        align-items     : center;
        gap             : 12px;
        padding         : 0.5rem 0;
        border-bottom   : 1px solid var(--element-hover-bg-color);

        &:last-child {
            border-bottom : none;
        }
    }

    .info {
        display        : flex;
        flex-direction : column;
        gap            : 2px;
    }

    .label {
        font-weight : bold;
    }

    .meta,
    .dead {
        font-size : 0.8rem;
        opacity   : 0.7;
    }

    .error {
        font-size : 0.8rem;
        color     : var(--error-bg-color);
    }

    .actions {
        display         : flex;
        flex-wrap       : wrap;
        justify-content : flex-end;
        gap             : 4px;

        button {
            margin : 0;

            &.danger {
                color : var(--error-bg-color);
            }

            &:disabled {
                opacity : 0.5;
                cursor  : default;
            }
        }
    }
}
</style>
