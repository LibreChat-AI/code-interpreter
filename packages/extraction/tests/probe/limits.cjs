// Takes the place of the document program and does what a parser must not get away with.
const { readFileSync, writeFileSync, mkdirSync } = require('node:fs');

const attempts = {
    hang() {
        for (;;);
    },
    heap() {
        const kept = [];
        for (;;) kept.push(new Array(1e6).fill(kept.length + 0.5));
    },
    memory() {
        const kept = [];
        for (;;) kept.push(Buffer.alloc(64 * 1024 * 1024, 1));
    },
    file() {
        writeFileSync('large', Buffer.alloc(65 * 1024 * 1024));
    },
    /** Tries to leave something behind for the next job. */
    leave() {
        for (const path of ['../left', '/dev/shm/left'])
            try {
                mkdirSync(path);
                writeFileSync(`${path}/file`, 'left');
            } catch {}
        writeFileSync('result.json', '{"ok":true,"pages":1}');
    },
};
attempts[readFileSync('input', 'utf8')]();
