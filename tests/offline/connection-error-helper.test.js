import {describe, it, expect, vi, beforeEach} from 'vitest';

const enterOffline = vi.fn();
const removeServer = vi.fn();

vi.mock('@js/Offline/OfflineService', () => ({default: {enterOffline}}));
vi.mock('@js/Manager/ServerManager', () => ({default: {removeServer}}));
vi.mock('@js/Repositories/ApiRepository', () => ({default: {findById: vi.fn()}}));
vi.mock('@js/Repositories/ServerRepository', () => ({default: {update: vi.fn(), findById: vi.fn()}}));
vi.mock('@js/Services/ToastService', () => ({default: {create: vi.fn(async () => null)}}));
vi.mock('@js/Services/SystemService', () => ({default: {getBrowserApi: () => ({runtime: {}, tabs: {}})}}));
vi.mock('@js/Manager/ErrorManager', () => ({default: {logError: vi.fn(), catch: vi.fn()}}));

describe('ConnectionErrorHelper offline branch', () => {
    beforeEach(() => vi.clearAllMocks());

    it('enters offline mode instead of removing the server', async () => {
        const ConnectionErrorHelper = (await import('@js/Helper/ConnectionErrorHelper')).default;
        const server = {getId: () => 's1', getLabel: () => 'srv', setEnabled: vi.fn(), setStatus: vi.fn()};

        await new ConnectionErrorHelper().processError(new TypeError('Failed to fetch'), server);

        expect(enterOffline).toHaveBeenCalledWith('network');
        expect(removeServer).not.toHaveBeenCalled();
    });
});
