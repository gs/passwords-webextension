import {describe, it, expect, vi, beforeEach} from 'vitest';

const enterOffline = vi.fn();
const removeServer = vi.fn();
const reloadServer = vi.fn();
let offlineState = false;

vi.mock('@js/Offline/OfflineService', () => ({default: {
    enterOffline,
    get offline() {
        return offlineState;
    }
}}));
vi.mock('@js/Manager/ServerManager', () => ({default: {removeServer, reloadServer}}));
vi.mock('@js/Repositories/ApiRepository', () => ({default: {findById: vi.fn()}}));
vi.mock('@js/Repositories/ServerRepository', () => ({default: {update: vi.fn(), findById: vi.fn()}}));
vi.mock('@js/Services/ToastService', () => ({default: {create: vi.fn(async () => null)}}));
vi.mock('@js/Services/SystemService', () => ({default: {getBrowserApi: () => ({runtime: {}, tabs: {}})}}));
vi.mock('@js/Manager/ErrorManager', () => ({default: {logError: vi.fn(), catch: vi.fn()}}));

describe('ConnectionErrorHelper offline branch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        offlineState = false;
    });

    it('enters offline mode instead of removing the server', async () => {
        const ConnectionErrorHelper = (await import('@js/Helper/ConnectionErrorHelper')).default;
        const server = {getId: () => 's1', getLabel: () => 'srv', setEnabled: vi.fn(), setStatus: vi.fn()};

        await new ConnectionErrorHelper().processError(new TypeError('Failed to fetch'), server);

        expect(enterOffline).toHaveBeenCalledWith('network');
        expect(removeServer).not.toHaveBeenCalled();
    });

    it('reloads the server when the offline toast is accepted', async () => {
        const ConnectionErrorHelper = (await import('@js/Helper/ConnectionErrorHelper')).default;
        const ServerRepository = (await import('@js/Repositories/ServerRepository')).default;
        const ToastService = (await import('@js/Services/ToastService')).default;
        const server = {getId: () => 's1', getLabel: () => 'srv', setEnabled: vi.fn(), setStatus: vi.fn()};

        ServerRepository.findById.mockResolvedValue(server);
        ToastService.create.mockResolvedValue('reload');

        await new ConnectionErrorHelper().processError(new TypeError('Failed to fetch'), server);
        await vi.waitFor(() => expect(reloadServer).toHaveBeenCalledWith(server));

        const config = ToastService.create.mock.calls[0][0];
        expect(config.message).toBe('ServerNetworkError');
        expect(config.options).toEqual({reload: 'ServerNetworkErrorReload'});
        expect(ServerRepository.findById).toHaveBeenCalledWith('s1');
        expect(removeServer).not.toHaveBeenCalled();
    });

    it('creates a single offline toast for the first network error', async () => {
        const ConnectionErrorHelper = (await import('@js/Helper/ConnectionErrorHelper')).default;
        const ToastService = (await import('@js/Services/ToastService')).default;
        const server = {getId: () => 's1', getLabel: () => 'srv', setEnabled: vi.fn(), setStatus: vi.fn()};

        await new ConnectionErrorHelper().processError(new TypeError('Failed to fetch'), server);

        expect(ToastService.create).toHaveBeenCalledTimes(1);
        expect(ToastService.create.mock.calls[0][0].message).toBe('ServerNetworkError');
        expect(enterOffline).toHaveBeenCalledTimes(1);
        expect(enterOffline).toHaveBeenCalledWith('network');
    });

    it('does not spam further offline toasts while already offline', async () => {
        const ConnectionErrorHelper = (await import('@js/Helper/ConnectionErrorHelper')).default;
        const ToastService = (await import('@js/Services/ToastService')).default;
        const server = {getId: () => 's1', getLabel: () => 'srv', setEnabled: vi.fn(), setStatus: vi.fn()};
        const helper = new ConnectionErrorHelper();

        await helper.processError(new TypeError('Failed to fetch'), server);
        offlineState = true;

        await helper.processError(new TypeError('Failed to fetch'), server);
        await helper.processError(new TypeError('NetworkError when attempting to fetch resource.'), server);

        expect(ToastService.create).toHaveBeenCalledTimes(1);
        expect(enterOffline).toHaveBeenCalledTimes(1);
    });
});
