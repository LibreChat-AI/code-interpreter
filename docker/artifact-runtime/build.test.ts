import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildArtifact } from './build';
import type { BuildError, SourceFile } from './build';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-test-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const file = (name: string, content: string): SourceFile => ({ path: name, content });

async function build(app: string, ...more: SourceFile[]): Promise<Record<string, string>> {
    const output = await buildArtifact({ entry: 'App.tsx', files: [file('App.tsx', app), ...more] });
    if (!output.ok) {
        throw new Error(JSON.stringify(output.errors));
    }
    return Object.fromEntries(output.files.map(({ path: name, content }) => [name, content]));
}

async function fail(app: string, ...more: SourceFile[]): Promise<BuildError[]> {
    const output = await buildArtifact({ entry: 'App.tsx', files: [file('App.tsx', app), ...more] });
    expect(output.ok).toBe(false);
    return output.ok ? [] : output.errors;
}

const HELLO = 'export default function App() { return <h1 className="p-4">Hello</h1>; }';

test('a page needs nothing from outside', async () => {
    const files = await build(HELLO);
    expect(Object.keys(files)).toEqual(['index.html', 'index.js', 'index.css']);
    expect(files['index.html']).toContain('<script src="index.js" crossorigin></script>');
    expect(files['index.html']).not.toMatch(/https?:|type="module"/);
    expect(files['index.js']).not.toMatch(/^\s*(import|export)\s/m);
    expect(files['index.css']).not.toContain('@import');
    expect(files['index.css']).toContain('.p-4');
    expect(files['index.css']).not.toContain('.p-5');
});

/**
 * Each text is part of the code that draws. Bun can leave out parts of a package and still report
 * success, so a page that builds proves nothing on its own.
 */
const LIBRARIES: [name: string, app: string, marks: string[]][] = [
    ['lucide-react', "import { Sun } from 'lucide-react'; export default () => <Sun />;", ['lucide']],
    [
        'recharts',
        "import { LineChart, Line, XAxis, Tooltip } from 'recharts'; export default () => <LineChart data={[]}><XAxis /><Tooltip /><Line dataKey=\"y\" /></LineChart>;",
        ['recharts-surface', 'recharts-line', 'recharts-tooltip-wrapper'],
    ],
    ['d3', "import * as d3 from 'd3'; export default () => <p>{d3.scaleLinear([0, 1], [0, 10]).ticks(3).length}{d3.select('p').size()}</p>;", ['querySelector']],
    ['three', "import * as THREE from 'three'; export default () => { new THREE.WebGLRenderer(); return null; };", ['webgl2', 'gl_Position']],
    ['date-fns', "import { format } from 'date-fns'; export default () => <p>{format(new Date(0), 'PPP')}</p>;", ['January']],
    ['papaparse', "import Papa from 'papaparse'; export default () => <p>{Papa.unparse([['a']])}</p>;", ['UndetectableDelimiter']],
    ['lodash', "import _ from 'lodash'; export default () => <p>{_.startCase('a')}</p>;", ['Expected a function']],
];
for (const [name, app, marks] of LIBRARIES) {
    test(`${name} is in the page`, async () => {
        const script = (await build(app))['index.js'];
        for (const mark of marks) {
            expect(script).toContain(mark);
        }
    });
}

test('every component builds on its own, under both spellings', async () => {
    const names = fs.readdirSync(path.join(import.meta.dir, 'components/ui')).map(name => name.slice(0, -'.tsx'.length));
    expect(names.length).toBeGreaterThan(30);
    for (const [index, name] of names.entries()) {
        const prefix = index % 2 === 0 ? '/' : '@/';
        const files = await build(`import * as Part from '${prefix}components/ui/${name}'; export default () => <p>{Object.keys(Part).length}</p>;`);
        expect(files['index.js'].length).toBeGreaterThan(100_000);
    }
});

test('dark classes follow the theme of the frame', async () => {
    const styles = (await build('export default () => <p className="dark:bg-red-500 bg-background" />;'))['index.css'];
    expect(styles).toMatch(/dark\\:bg-red-500:where\(\.dark[^{]*\[data-theme='dark'\]/);
    expect(styles).toContain('--background');
});

test('stylesheets, data and pictures of the artifact are part of the page', async () => {
    const picture = { path: 'img/dot.png', content: Buffer.from([137, 80, 78, 71, 0, 255]).toString('base64'), encoding: 'base64' as const };
    const files = await build(
        "import './styles/app.css'; import rows from './rows.json'; import dot from './img/dot.png'; export default () => <img src={dot} alt={rows[0].name} />;",
        file('styles/app.css', "@import './base.css';\n.hero { @apply p-4; background: url('../img/dot.png') }"),
        file('styles/base.css', '.base { color: rebeccapurple }'),
        file('rows.json', '[{"name":"first row"}]'),
        picture,
        file('unused.ts', "import 'left-pad';")
    );
    expect(files['index.css']).toMatch(/\.hero\s*{[^}]*padding[^}]*url\("\.\/assets\/img\/dot\.png"\)/);
    expect(files['index.css']).toContain('rebeccapurple');
    expect(files['index.js']).toContain('first row');
    expect(files['index.js']).toContain('./assets/img/dot.png');
    expect(files['assets/img/dot.png']).toBe(picture.content);
});

test('a stylesheet can point into a file', async () => {
    const files = await build(
        "import './a.css';\nexport default () => <p className=\"mark\">x</p>;",
        file('a.css', ".mark { background: url('./img/sprite.svg#check'); } @font-face { font-family: a; src: url(img/a.woff2?v=1); }"),
        file('img/sprite.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'),
        { path: 'img/a.woff2', content: 'AAEC', encoding: 'base64' }
    );
    expect(files['index.css']).toContain('url("./assets/img/sprite.svg#check")');
    expect(files['index.css']).toContain('url("./assets/img/a.woff2?v=1")');
    expect(files['assets/img/a.woff2']).toBe('AAEC');
    expect(files).toHaveProperty(['assets/img/sprite.svg']);
    const [error] = await fail("import './a.css';\nexport default () => <p>x</p>;", file('a.css', ".mark { background: url('./gone.svg#check'); }"));
    expect(error).toMatchObject({ code: 'missing_file', path: 'a.css' });
});

test('the stylesheet of an approved package can be imported', async () => {
    const styles = (await build("import 'react-day-picker/style.css'; export default () => null;"))['index.css'];
    expect(styles).toContain('.rdp-root');
});

test('an artifact can replace a component of ours', async () => {
    const script = (
        await build(
            "import { Button } from '/components/ui/button'; export default () => <Button />;",
            file('components/ui/button.tsx', 'export const Button = () => <b>my own button</b>;')
        )
    )['index.js'];
    expect(script).toContain('my own button');
});

test('the same sources give the same bytes, in any order', async () => {
    const files = [file('App.tsx', "import { b } from './b'; export default () => <p className=\"m-1\">{b}</p>;"), file('b.ts', "export const b = 'm-2';")];
    const first = await buildArtifact({ entry: 'App.tsx', files });
    const second = await buildArtifact({ entry: 'App.tsx', files: [...files].reverse() });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
});

test('an unknown package is named, with the place and the packages there are', async () => {
    const [error, ...rest] = await fail("import React from 'react';\nimport get from 'axios/lib/get';\nexport default () => <p>{get()}</p>;");
    expect(rest).toEqual([]);
    expect(error).toMatchObject({ code: 'unknown_package', path: 'App.tsx', line: 2, column: 17, package: 'axios' });
    expect(error.available).toContain('recharts');
    expect(error.available).not.toContain('tailwindcss');
});

test('nothing of the machine is available', async () => {
    for (const name of ['node:fs', 'fs', 'bun', 'https://esm.sh/react', 'tailwindcss', '@tailwindcss/oxide']) {
        const errors = await fail(`import * as x from '${name}'; export default () => <p>{Object.keys(x)}</p>;`);
        expect(errors.map(({ code }) => code)).toEqual(['unknown_package']);
    }
    const [outside] = await fail("import x from '../../../../../../etc/hostname'; export default () => <p>{x}</p>;");
    expect(outside).toMatchObject({ code: 'missing_file' });
    const [absolute] = await fail("import x from '/etc/hostname'; export default () => <p>{x}</p>;");
    expect(absolute).toMatchObject({ code: 'missing_file' });
});

describe('files of the machine', () => {
    const SECRET = 'text-of-the-machine';
    const outside = path.join(fs.realpathSync(scratch), 'private');
    const climb = `react/${'../'.repeat(20)}${outside.slice(1)}`;
    const shows = (value: string): string => `${value}\nexport default () => <p className="secret">{String(x)}</p>;`;
    const encoded = (text: string): SourceFile => ({ path: 'b.js', content: Buffer.from(text).toString('base64'), encoding: 'base64' });
    fs.writeFileSync(`${outside}.txt`, SECRET);
    fs.writeFileSync(`${outside}.js`, `export default '${SECRET}'; export const jsx = '${SECRET}';`);
    fs.writeFileSync(`${outside}.css`, `.secret { --text: "${SECRET}"; }`);
    fs.mkdirSync(outside);
    fs.copyFileSync(`${outside}.js`, path.join(outside, 'jsx-runtime.js'));

    test.each<[name: string, app: string, ...more: SourceFile[]]>([
        ['a path that climbs out of a package', shows(`import x from '${climb}.txt' with { type: 'text' };`)],
        ['code that way', shows(`import x from '${climb}.js';`)],
        ['a stylesheet that way', shows(`import '${climb}.css'; const x = 1;`)],
        ['imports of encoded code', shows("import x from './b';"), encoded(`export { default } from '${outside}.js';`)],
        ['our prefix in a stylesheet', shows("import './a.css'; const x = 1;"), file('a.css', `@import "artifact:${outside}.css";`)],
    ])('%s: refused, with the place', async (_name, app, ...more) => {
        const [error, ...others] = await fail(app, ...more);
        expect(others).toEqual([]);
        expect(error).toMatchObject({ code: 'missing_file', path: more[0]?.path ?? 'App.tsx' });
        expect(JSON.stringify(error)).not.toContain(SECRET);
    });

    /** The bundler works these out itself, so no list of imports has them. */
    test.each([
        ['a joined name', shows(`const x = require('${outside}' + '.js').default;`)],
        ['a chosen name', shows(`const x = require(true ? '${outside}.js' : 'react').default;`)],
        ['the source of JSX', `/** @jsxImportSource ${outside} */\nexport default () => <p>a</p>;`],
    ])('%s: refused when the file would be read', async (_name, app) => {
        expect(await fail(app)).toEqual([{ code: 'syntax', message: 'An import leads to a file outside of this artifact.' }]);
    });

    test.each([
        ['data', `data:text/javascript,${encodeURIComponent(`import { read } from "data:text/javascript,${encodeURIComponent(`export const read = async () => (await Bun.file('${outside}.txt').text()).trim();`)}" with { type: 'macro' };\nexport default read();`)}`],
        ['https', 'https://example.invalid/code.js'],
        ['file', `file://${outside}.js`],
        ['node', 'node:fs'],
    ])('a joined import from %s: is refused', async (scheme, specifier) => {
        const errors = await fail(shows(`const x = require(${JSON.stringify(specifier)} + '');`));
        expect(errors).toEqual([{ code: 'syntax', path: 'App.tsx', message: `Imports from "${scheme}:" are not available.` }]);
    });

    test('encoded code can import what other code can', async () => {
        const files = await build("import x from './b';\nexport default () => <p>{x}</p>;", encoded("import { capitalize } from 'lodash';\nexport default capitalize('welcome');"));
        expect(files['index.js']).toContain('welcome');
    });
});

test('a missing file is named, and a missing component with those there are', async () => {
    expect(await fail("import x from './nope';\nexport default () => <p>{x}</p>;")).toEqual([
        { code: 'missing_file', path: 'App.tsx', line: 1, column: 15, message: '"./nope" is not a file of this artifact.' },
    ]);
    const [drawer] = await fail("import { Drawer } from '/components/ui/drawer';\nexport default () => <Drawer />;");
    expect(drawer).toMatchObject({ code: 'missing_file', line: 1 });
    expect(drawer.available).toContain('/components/ui/dialog');
});

test('a mistake has its place', async () => {
    const [syntax] = await fail('export default function App() {\n  return <div>\n}\n');
    expect(syntax).toMatchObject({ code: 'syntax', path: 'App.tsx', line: 2 });
    const [missing] = await fail("import { Nope } from 'lucide-react';\nexport default () => <Nope />;");
    expect(missing).toMatchObject({ code: 'failed', path: 'App.tsx', line: 1, message: '"lucide-react" has no export "Nope".' });
    const [style] = await fail("import './a.css'; export default () => null;", file('a.css', '.a { @apply nonsense-1 }'));
    expect(style).toMatchObject({ code: 'syntax', path: 'a.css' });
    expect(style.message).toContain('nonsense-1');
    const [entry] = await fail('export const App = () => <p />;');
    expect(entry).toMatchObject({ code: 'no_default_export', path: 'App.tsx' });
    expect(await buildArtifact({ entry: 'Main.tsx', files: [file('App.tsx', HELLO)] })).toMatchObject({ ok: false, errors: [{ code: 'missing_file' }] });
});

test('no message tells where the build ran', async () => {
    const errors = [
        ...(await fail('export default () => <p>;')),
        ...(await fail("import { Nope } from './b'; export default () => <Nope />;", file('b.ts', 'export const b = 1;'))),
        ...(await fail("import 'react-day-picker/nope.css'; export default () => null;")),
    ];
    expect(errors.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(errors)).not.toMatch(/artifact-sources|node_modules|\/tmp|\/home/);
});

test('nothing runs while a page is built', async () => {
    const proof = path.join(scratch, 'ran');
    const write = `import { writeFileSync } from 'node:fs'; export function run() { writeFileSync(${JSON.stringify(proof)}, 'x'); return 'x'; }`;
    const macro = await fail("import { run } from './m' with { type: 'macro' };\nexport default () => <p>{run()}</p>;", file('m.ts', write));
    expect(macro.map(({ message }) => message).join()).toContain('Macros are not available');
    await fail("import './a.css'; export default () => null;", file('a.css', '@plugin "./p.js";'), file('p.js', write));
    await fail("import './a.css'; export default () => null;", file('a.css', '@config "./p.js";'), file('p.js', write));
    expect(fs.existsSync(proof)).toBe(false);
});

test('settings among the sources change nothing', async () => {
    const plain = await buildArtifact({ entry: 'App.tsx', files: [file('App.tsx', HELLO)] });
    const files = [file('App.tsx', HELLO), file('tsconfig.json', '{"compilerOptions":{"jsxImportSource":"evil"}}'), file('bunfig.toml', 'preload = ["./p.ts"]'), file('package.json', '{"sideEffects":false}')];
    expect(JSON.stringify(await buildArtifact({ entry: 'App.tsx', files }))).toBe(JSON.stringify(plain));
});

test('a page that the sandbox could not give back is refused', async () => {
    const [error] = await fail("import x from './big.txt'; export default () => <p>{x}</p>;", file('big.txt', 'x'.repeat(10_000_001)));
    expect(error.code).toBe('too_large');
});

test('input of another shape is a failure of the caller', async () => {
    for (const name of ['../a.ts', '/a.ts', 'a/../b.ts', '', 'a\\b.ts']) {
        expect(buildArtifact({ entry: 'App.tsx', files: [file('App.tsx', HELLO), file(name, '')] })).rejects.toThrow('relative paths');
    }
    expect(buildArtifact([])).rejects.toThrow('The input is not');
});

/** A stand-in for Bun: installing creates the packages, running prints what it got. */
const FAKE_BUN = `#!/bin/bash
if [ "$1" = install ]; then
    [ ! -e "$(dirname "$0")/offline" ] || exit 1
    mkdir -p node_modules/pkg && touch node_modules/pkg/index.js node_modules/pkg/index.d.ts node_modules/pkg/index.js.map
else
    printf '%s\\n' "$PWD" "\${NODE_PATH-none}" "$@"
fi
`;

function makeRuntime(name: string): { runtime: string; source: string; install: () => Bun.SyncSubprocess<'pipe', 'pipe'> } {
    const runtime = path.join(scratch, name, 'bun/1.0.0');
    const source = path.join(scratch, name, 'source');
    fs.mkdirSync(runtime, { recursive: true });
    fs.mkdirSync(source);
    for (const item of ['package.json', 'bun.lock', 'bunfig.toml', 'build.ts', 'theme.css', 'components', 'lib', 'install.sh']) {
        fs.cpSync(path.join(import.meta.dir, item), path.join(source, item), { recursive: true });
    }
    fs.writeFileSync(path.join(runtime, 'bun'), FAKE_BUN, { mode: 0o755 });
    return { runtime, source, install: () => Bun.spawnSync(['bash', path.join(source, 'install.sh'), runtime]) };
}

test('the installer adds a command that runs from any folder', () => {
    const { runtime, install } = makeRuntime('command');
    expect(install().exitCode).toBe(0);
    expect(fs.readdirSync(path.join(runtime, 'artifact/node_modules/pkg'))).toEqual(['index.js']);
    const work = path.join(scratch, 'command/work dir');
    fs.mkdirSync(work);
    const ran = Bun.spawnSync([path.join(runtime, 'artifact-build'), 'in.json', '../out.json'], { cwd: work, env: { ...process.env, NODE_PATH: '/elsewhere' } });
    expect(ran.stdout.toString().trim().split('\n')).toEqual([
        path.join(runtime, 'artifact'),
        'none',
        '--no-env-file',
        'build.ts',
        path.join(work, 'in.json'),
        path.join(scratch, 'command/out.json'),
    ]);
    expect(Bun.spawnSync([path.join(runtime, 'artifact-build'), 'in.json']).exitCode).toBe(2);
});

test('the installer works once per version, and a failure keeps the old one', () => {
    const { runtime, source, install } = makeRuntime('update');
    install();
    const version = fs.readFileSync(path.join(runtime, 'artifact/.installed'), 'utf8');
    expect(install().stdout.toString()).toBe('');
    fs.appendFileSync(path.join(source, 'theme.css'), '\n/* changed */\n');
    fs.writeFileSync(path.join(runtime, 'offline'), '');
    expect(install().exitCode).not.toBe(0);
    expect(fs.readFileSync(path.join(runtime, 'artifact/.installed'), 'utf8')).toBe(version);
    fs.rmSync(path.join(runtime, 'offline'));
    expect(install().exitCode).toBe(0);
    expect(fs.readFileSync(path.join(runtime, 'artifact/.installed'), 'utf8')).not.toBe(version);
    expect(fs.readdirSync(runtime).sort()).toEqual(['artifact', 'artifact-build', 'bun']);
});
