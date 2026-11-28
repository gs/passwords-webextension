import 'fake-indexeddb/auto';

// Browser globals are absent under Node; SystemService touches them at import time.
globalThis.browser = {runtime: {}, storage: {}};
