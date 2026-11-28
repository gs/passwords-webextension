import EnhancedClassLoader from 'passwords-client/enhanced-class-loader';
import {wrap} from '@js/Offline/OfflineApiRequest';

// BasicClassLoader merges the caller overrides over the default map, so installing the wrapper through
// _getDefaultClasses() would be overwritten by ApiRepository's own 'network.request' override. getClass is
// the last seam before a request is handed to the client, hence the override there.
export default class OfflineClassLoader extends EnhancedClassLoader {

    constructor(overrides = {}, deps) {
        super(overrides);
        this._deps = deps;
    }

    getClass(name, ...args) {
        let instance = super.getClass(name, ...args);

        // A failed dependency setup must not disable the client: without dependencies the request stays
        // unwrapped and the extension works uncached.
        if(name !== 'network.request' || !this._deps) return instance;

        return wrap(instance, this._deps);
    }
}
