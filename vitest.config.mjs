import {defineConfig} from 'vitest/config';
import {fileURLToPath} from 'node:url';

const path = (p) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
    resolve: {
        alias: {
            '@js': path('./src/js'),
            '@vue': path('./src/vue'),
            '@': path('./src')
        }
    },
    test: {
        environment: 'node',
        include: ['tests/**/*.test.js'],
        setupFiles: ['tests/setup.js']
    }
});
