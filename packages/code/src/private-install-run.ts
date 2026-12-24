import { fileURLToPath } from 'node:url';

import { detachInstalledFiles } from './private-install.js';

/**
 * Imported first by `cli.ts`, for its effect: modules evaluate in import order, so this
 * finishes before a dependency maps its native library from a file it shares.
 */
try {
    detachInstalledFiles(fileURLToPath(new URL('..', import.meta.url)));
} catch (error) {
    process.stderr.write(`librechat-code: ${error instanceof Error ? error.message : 'Installation check failed'}\n`);
    process.exit(1);
}
