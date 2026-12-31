import { join } from 'node:path';
import { createRequire } from 'node:module';
import { readSecret, verifierFile } from './credential.js';
import { endpoint, settings } from './config.js';
import { RestrictedBackend } from './backend.js';
import { extractionServer } from './server.js';

const root = join(import.meta.dirname, '..');
const { resolve } = createRequire(import.meta.url);
const jobs = process.env.EXTRACTION_JOBS_DIR || '/jobs';

try {
    const address = endpoint();
    const options = settings();
    const verifier = await readSecret(verifierFile());
    const backend = new RestrictedBackend(
        {
            jobs,
            container: process.pid === 1,
            guard: join(root, 'native/guard'),
            seal: join(root, 'native/seal.so'),
            sealed: join(root, 'native/sealed.cjs'),
            node: process.execPath,
            program: resolve('@librechat/documents/worker'),
            pictures: resolve('@librechat/documents/pictures'),
        },
        options
    );
    await backend.start();
    const server = extractionServer(backend, {
        verifier,
        concurrency: backend.concurrency,
        pictureConcurrency: backend.pictureConcurrency,
        pictureBytes: options.pictureMb * 1024 * 1024,
        deadlineMs: options.deadlineMs,
        isolation: { landlock: backend.landlock },
    });
    server.on('error', () => {
        console.error('EXTRACTION_UNAVAILABLE');
        process.exit(1);
    });
    server.listen(address, () => {
        console.log(
            backend.landlock
                ? `Extraction service ready: Landlock ABI ${backend.landlock}, ${backend.concurrency} documents and ${backend.pictureConcurrency} pictures at a time`
                : 'Extraction service ready: this kernel has no Landlock, so it reads one file at a time'
        );
    });
    const shutdown = () => {
        server.close(() => process.exit(0));
        server.closeAllConnections();
        setTimeout(() => process.exit(0), 5000).unref();
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
} catch (error) {
    console.error(
        'EXTRACTION_UNAVAILABLE',
        error instanceof Error ? error.message : ''
    );
    process.exit(1);
}
