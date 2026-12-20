/**
 * Builds a React artifact into files a browser can open without anything else:
 *
 *   artifact-build <input.json> <output.json>
 *
 *   input   { entry, files: [{ path, content, encoding? }] }
 *   output  { ok: true,  toolchain, entry, files: [{ path, content, encoding? }] }
 *           { ok: false, toolchain, errors: [{ code, path?, line?, column?, message, package?, available? }] }
 *
 * Sources that do not build are an answer, so the exit code is 0 for both. Anything else means that
 * the program failed. It asks nothing from the network.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { compile } from 'tailwindcss';
import { Scanner } from '@tailwindcss/oxide';
import manifest from './package.json';

export interface SourceFile {
    path: string;
    content: string;
    encoding?: 'base64';
}

export interface BuildInput {
    entry: string;
    files: SourceFile[];
}

export type ErrorCode =
    | 'syntax'
    | 'unknown_package'
    | 'missing_file'
    | 'no_default_export'
    | 'too_large'
    | 'failed';

export interface BuildError {
    code: ErrorCode;
    path?: string;
    line?: number;
    column?: number;
    message: string;
    package?: string;
    available?: string[];
}

export type BuildOutput =
    | { ok: true; toolchain: string; entry: string; files: SourceFile[] }
    | { ok: false; toolchain: string; errors: BuildError[] };

const HERE = import.meta.dir;
const MAX_ERRORS = 20;
const MAX_MESSAGE = 500;
/** The sandbox gives back files of up to 10 MB, and the answer is one file. */
const MAX_OUTPUT_BYTES = 10_000_000;

const CODE = ['.tsx', '.ts', '.jsx', '.js', '.mjs'];
/** Read as text however they were sent, so that their imports are always looked at. */
const TEXT = [...CODE, '.json', '.css'];
const ENDINGS = ['', ...CODE, '.json', '.css', ...CODE.map(ending => `/index${ending}`)];
/** They would change how the sources are read. The build has settings of its own. */
const IGNORED = new Set(['package.json', 'tsconfig.json', 'jsconfig.json', 'bunfig.toml']);
/** Used by the build, and nothing for a page to import. */
const TOOLS = new Set(['tailwindcss', '@tailwindcss/oxide', 'tw-animate-css']);

const PACKAGES = Object.keys(manifest.dependencies)
    .filter(name => !TOOLS.has(name))
    .sort();
const APPROVED = new Set(PACKAGES);

/** Our copies of the shadcn components, under the paths that artifacts import them from. */
const OWN_FILES = new Map(
    ['lib/utils.ts', ...fs.readdirSync(path.join(HERE, 'components/ui')).sort().map(name => `components/ui/${name}`)]
        .map(name => [name, fs.readFileSync(path.join(HERE, name), 'utf8')] as const)
);
const COMPONENTS = [...OWN_FILES.keys()]
    .filter(name => name.startsWith('components/'))
    .map(name => `/${name.replace(/\.tsx$/, '')}`);

/** Changes exactly when the same sources could build into something else. */
export function readToolchain(): string {
    const hash = createHash('sha256').update(Bun.version);
    for (const name of ['bun.lock', 'build.ts', 'theme.css']) {
        hash.update(`\0${name}\0`).update(fs.readFileSync(path.join(HERE, name)));
    }
    for (const [name, text] of OWN_FILES) {
        hash.update(`\0${name}\0`).update(text);
    }
    return hash.digest('hex').slice(0, 16);
}

const packageOf = (specifier: string): string =>
    specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');

const isSafe = (name: string): boolean =>
    name.length > 0 && !/[\\\0]/.test(name) && path.posix.normalize(name) === name && !/^(\/|\.\.?(\/|$))/.test(name);

function parse(value: unknown): BuildInput {
    const { entry, files } = (value ?? {}) as Partial<BuildInput>;
    const isFile = (file: SourceFile): boolean =>
        typeof file?.path === 'string' && isSafe(file.path) && typeof file.content === 'string' &&
        (file.encoding === undefined || file.encoding === 'base64');
    if (typeof entry !== 'string' || !Array.isArray(files) || !files.every(isFile)) {
        throw new Error('The input is not { entry, files: [{ path, content }] } with relative paths');
    }
    return { entry, files };
}

/** Where a specifier stands in a source. The bundler tells it only for what it resolves itself. */
function locate(text: string, specifier: string): { line?: number; column?: number } {
    const lines = text.split('\n');
    for (const quote of ['"', "'", '`']) {
        const index = lines.findIndex(line => line.includes(quote + specifier + quote));
        if (index >= 0) {
            return { line: index + 1, column: lines[index]!.indexOf(quote + specifier + quote) + 1 };
        }
    }
    return {};
}

const isRooted = (specifier: string): boolean => /^(@\/|\/)/.test(specifier);
const isPath = (specifier: string): boolean => specifier.startsWith('.') || isRooted(specifier);

/** A source that cannot be read has none here. The bundler then says what is wrong with it. */
function importsOf(name: string, text: string): string[] {
    const loader = /\.tsx?$/.test(name) ? (name.endsWith('.ts') ? 'ts' : 'tsx') : 'jsx';
    try {
        return new Bun.Transpiler({ loader }).scanImports(text).map(({ path: specifier }) => specifier);
    } catch {
        return [];
    }
}

class Sources {
    readonly texts = new Map<string, string>();
    readonly binary = new Map<string, Uint8Array>();
    readonly errors: BuildError[] = [];
    /** The sources that the page uses, and its stylesheets in the order it imports them. */
    readonly used = new Set<string>();
    readonly styles = new Set<string>();
    readonly assets = new Set<string>();

    constructor(files: SourceFile[]) {
        for (const [name, text] of OWN_FILES) {
            this.texts.set(name, text);
        }
        for (const { path: name, content, encoding } of files) {
            if (IGNORED.has(path.posix.basename(name))) {
                continue;
            }
            if (encoding !== 'base64') {
                this.texts.set(name, content);
            } else if (TEXT.includes(path.posix.extname(name))) {
                this.texts.set(name, Buffer.from(content, 'base64').toString('utf8'));
            } else {
                this.binary.set(name, Buffer.from(content, 'base64'));
            }
        }
    }

    has(name: string): boolean {
        return this.texts.has(name) || this.binary.has(name);
    }

    find(name: string): string | undefined {
        return ENDINGS.map(ending => name + ending).find(candidate => this.has(candidate));
    }

    /** The file that `importer` means, or undefined after noting what is wrong. */
    resolve(specifier: string, importer: string): string | undefined {
        const name = path.posix.normalize(
            isRooted(specifier) ? specifier.replace(/^(@\/|\/)/, '') : path.posix.join(path.posix.dirname(importer), specifier)
        );
        const found = this.find(name);
        if (found) {
            return found;
        }
        const isComponent = name.startsWith('components/ui/');
        this.errors.push({
            code: 'missing_file',
            path: importer,
            ...locate(this.texts.get(importer) ?? '', specifier),
            message: isComponent
                ? `There is no component "${specifier}".`
                : `"${specifier}" is not a file of this artifact.`,
            ...(isComponent && { available: COMPONENTS }),
        });
        return undefined;
    }

    /** Follows the imports from the entry, and notes what is missing or not approved. */
    walk(name: string): void {
        if (this.used.has(name)) {
            return;
        }
        this.used.add(name);
        for (const specifier of importsOf(name, this.texts.get(name) ?? '')) {
            if (!isPath(specifier)) {
                if (!APPROVED.has(packageOf(specifier))) {
                    this.refuse(specifier, name);
                } else if (/(^|[\\/])\.\.?([\\/]|$)/.test(specifier)) {
                    this.errors.push({
                        code: 'missing_file',
                        path: name,
                        ...locate(this.texts.get(name) ?? '', specifier),
                        message: `"${specifier}" is not a file of the package.`,
                    });
                } else if (specifier.endsWith('.css')) {
                    this.styles.add(specifier);
                }
                continue;
            }
            const found = this.resolve(specifier, name);
            const ending = path.posix.extname(found ?? '');
            if (found && CODE.includes(ending)) {
                this.walk(found);
            } else if (found && ending === '.css') {
                this.styles.add(found);
            }
        }
    }

    refuse(specifier: string, importer: string): void {
        const name = /^[a-z]+:/i.test(specifier) ? specifier : packageOf(specifier);
        this.errors.push({
            code: 'unknown_package',
            path: importer,
            ...locate(this.texts.get(importer) ?? '', specifier),
            message: `"${name}" is not available. Only the listed packages are.`,
            package: name,
            available: PACKAGES,
        });
    }
}

/** The installed packages. Nothing else on this machine is for an artifact to read. */
const INSTALLED = fs.realpathSync(path.join(HERE, 'node_modules'));

function readPackaged(specifier: string): string {
    let file = '';
    try {
        file = fs.realpathSync(Bun.resolveSync(specifier, HERE));
    } catch {
        // Answered below, like a file that is somewhere else.
    }
    if (!file.startsWith(INSTALLED + path.sep)) {
        throw new Error(`"${specifier}" is not a file of this package.`);
    }
    return fs.readFileSync(file, 'utf8');
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Tailwind for the classes the page uses, and the stylesheets it imports. */
async function buildStyles(sources: Sources): Promise<string> {
    const own: Record<string, string> = {
        tailwindcss: path.join(HERE, 'node_modules/tailwindcss/index.css'),
        'tw-animate-css': path.join(HERE, 'node_modules/tw-animate-css/dist/tw-animate.css'),
        'artifact-theme': path.join(HERE, 'theme.css'),
    };
    const readOwn = (name: string, text: string): string =>
        text
            .replace(/@tailwind\s+(base|components|utilities)\s*;/g, '')
            .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (whole, _quote: string, target: string) => {
                if (/^([a-z]+:|\/\/|#)/i.test(target)) {
                    return whole;
                }
                /** What follows the path picks a part of the file, like one picture of a sprite. */
                const suffix = /[?#].*$/.exec(target)?.[0] ?? '';
                const file = target.slice(0, target.length - suffix.length);
                const found = sources.resolve(isPath(file) ? file : `./${file}`, name);
                if (!found) {
                    return whole;
                }
                sources.assets.add(found);
                return `url("./assets/${found}${suffix}")`;
            });
    const root = [
        '@layer theme, base, components, utilities;',
        ...['tailwindcss', 'tw-animate-css', 'artifact-theme'].map(id => `@import "${id}";`),
        ...[...sources.styles].map(name => `@import "artifact:${name}";`),
    ].join('\n');

    let current = '';
    try {
        const compiler = await compile(root, {
            base: '',
            async loadStylesheet(id, base) {
                if (own[id]) {
                    return { path: id, base: '', content: fs.readFileSync(own[id], 'utf8') };
                }
                const target = id.replace(/^artifact:/, '');
                /** The prefix is ours. In a stylesheet of the sources it has no meaning. */
                const isImported = base === '' && target !== id && sources.styles.has(target);
                if (isImported && !sources.texts.has(target)) {
                    return { path: id, base: '', content: readPackaged(target) };
                }
                const name = isImported ? target : sources.resolve(isPath(id) ? id : `./${id}`, base || 'index.css');
                if (!name) {
                    return { path: id, base, content: '' };
                }
                current = name;
                return { path: id, base: name, content: readOwn(name, sources.texts.get(name) ?? '') };
            },
            async loadModule(id) {
                throw new Error(`"${id}" cannot be loaded: plugins and configuration files are not available.`);
            },
        });
        const candidates = new Scanner({}).scanFiles(
            [...sources.used].sort().map(name => ({
                content: sources.texts.get(name) ?? '',
                extension: path.posix.extname(name).slice(1),
            }))
        );
        return compiler.build(candidates.sort());
    } catch (error) {
        sources.errors.push({
            code: 'syntax',
            ...(current && { path: current }),
            message: error instanceof Error ? error.message : String(error),
        });
        return '';
    }
}

type BundlerLog = BuildMessage | ResolveMessage;

/** One message of the bundler, without the places on this machine. */
function describe(log: BundlerLog, root: string, entry: string): BuildError {
    const position = log.position;
    const name = position?.file ? path.relative(root, position.file) : '';
    const isOwn = name !== '' && !name.startsWith('..');
    if (/No matching export in .* for import "default"/.test(log.message) && name === MAIN) {
        return { code: 'no_default_export', path: entry, message: 'The entry needs a default export: the component to show.' };
    }
    const missing = /No matching export in "([^"]*)" for import "([^"]*)"/.exec(log.message);
    const origin = missing?.[1]?.split('node_modules/').pop() ?? '';
    const from = missing?.[1]?.includes(`/${APP}/`) || !missing ? origin.replace(new RegExp(`^${APP}/`), '') : packageOf(origin);
    const line = position?.lineText?.trim();
    let message = log.message.split(root).join('');
    if (missing) {
        message = `"${from}" has no export "${missing[2]}".`;
    } else if (message.includes('macros cannot be run')) {
        message = 'Macros are not available: nothing runs while the page is built.';
    } else if (message === 'Syntax Error' && line) {
        message = `Syntax error at: ${line}`;
    }
    return {
        code: missing ? 'failed' : 'syntax',
        /** An error from a hook has the file, and 0 for its line. */
        ...(isOwn && { path: name, ...(position!.line > 0 && { line: position!.line, column: position!.column }) }),
        message,
    };
}

const APP = 'artifact-sources';
const MAIN = '.artifact-main.tsx';

const main = (entry: string): string =>
    [
        "import { createElement } from 'react';",
        "import { createRoot } from 'react-dom/client';",
        `import App from ${JSON.stringify(`./${entry}`)};`,
        "createRoot(document.getElementById('root')!).render(createElement(App));",
    ].join('\n');

/**
 * `crossorigin`, because LibreChat asks for the script that way to learn of its errors. Without it
 * the browser would load the script twice.
 */
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="index.css">
</head>
<body>
<div id="root"></div>
<script src="index.js" crossorigin></script>
</body>
</html>
`;

async function bundle(sources: Sources, entry: string, workspace: string): Promise<string> {
    /**
     * Below a `node_modules`, because that is where Bun refuses macros: imports that run code while
     * bundling. One level up are the approved packages, and only those.
     */
    const root = path.join(workspace, 'page/node_modules', APP);
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(path.join(HERE, 'node_modules'), path.join(workspace, 'node_modules'));
    for (const [name, content] of [...sources.texts, ...sources.binary]) {
        const target = path.join(root, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    }
    fs.writeFileSync(path.join(root, MAIN), main(entry));
    const readable = [fs.realpathSync(root), INSTALLED].map(escapeRegExp).join('|');

    const result = await Bun.build({
        entrypoints: [path.join(root, MAIN)],
        target: 'browser',
        format: 'iife',
        minify: true,
        throw: false,
        env: 'disable',
        define: { 'process.env.NODE_ENV': '"production"' },
        plugins: [
            {
                name: 'artifact',
                setup(build) {
                    /**
                     * Only our own short paths. A hook that also sees the imports of packages makes
                     * Bun drop exports of those without side effects, and it still reports success.
                     */
                    build.onResolve({ filter: /^(@\/|\/(?!.*\/artifact-sources\/))/ }, ({ path: specifier }) => {
                        const found = sources.find(path.posix.normalize(specifier.replace(/^(@\/|\/)/, '')));
                        return found ? { path: path.join(root, found) } : undefined;
                    });
                    /**
                     * No `data:`, `https:` or `file:`. Code in a data URL is not below a
                     * `node_modules`, so Bun would run its macros.
                     */
                    build.onResolve({ filter: /^\s*[a-z][a-z0-9+.-]*:/i }, ({ path: specifier }) => {
                        throw new Error(`Imports from "${specifier.trim().split(':')[0]}:" are not available.`);
                    });
                    /** Whatever led there: the walk looks at names, this at the file that would be read. */
                    build.onLoad({ filter: new RegExp(`^(?!(${readable})/)`) }, () => {
                        throw new Error('An import leads to a file outside of this artifact.');
                    });
                    build.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' }));
                    build.onLoad({ filter: new RegExp(`/${APP}/.*(?<!\\.(tsx?|jsx|m?js|json|css))$`) }, ({ path: file }) => {
                        const name = path.relative(root, file);
                        sources.assets.add(name);
                        return { contents: `export default ${JSON.stringify(`./assets/${name}`)};`, loader: 'js' };
                    });
                },
            },
        ],
    });
    if (result.success) {
        return result.outputs[0]!.text();
    }
    /**
     * What the walk has noted already comes back as unresolved or from a hook, in other words and
     * without a line. Bun also enters the refused packages, and reports mistakes from inside them.
     */
    const hasNoted = sources.errors.length > 0;
    for (const log of result.logs as BundlerLog[]) {
        const error = describe(log, root, entry);
        if (!hasNoted || (log.name !== 'ResolveMessage' && error.line !== undefined)) {
            sources.errors.push(error);
        }
    }
    return '';
}

export async function buildArtifact(value: unknown): Promise<BuildOutput> {
    const { entry, files } = parse(value);
    const toolchain = readToolchain();
    const sources = new Sources(files);
    const refuse = (errors: BuildError[]): BuildOutput => ({
        ok: false,
        toolchain,
        errors: errors
            .sort((a, b) => (a.path ?? '').localeCompare(b.path ?? '') || (a.line ?? 0) - (b.line ?? 0) || a.message.localeCompare(b.message))
            .slice(0, MAX_ERRORS)
            .map(error => ({ ...error, message: error.message.slice(0, MAX_MESSAGE) })),
    });
    if (!files.some(file => file.path === entry) || !CODE.includes(path.posix.extname(entry))) {
        return refuse([{ code: 'missing_file', path: entry, message: `The entry "${entry}" is not a source file of this artifact.` }]);
    }

    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-'));
    try {
        sources.walk(entry);
        const script = await bundle(sources, entry, workspace);
        const styles = sources.errors.length === 0 ? await buildStyles(sources) : '';
        if (sources.errors.length > 0) {
            return refuse(sources.errors);
        }
        const output: BuildOutput = {
            ok: true,
            toolchain,
            entry: 'index.html',
            files: [
                { path: 'index.html', content: PAGE },
                { path: 'index.js', content: script },
                { path: 'index.css', content: styles },
                ...[...sources.assets].sort().map((name): SourceFile => {
                    const bytes = sources.binary.get(name);
                    return bytes
                        ? { path: `assets/${name}`, content: Buffer.from(bytes).toString('base64'), encoding: 'base64' }
                        : { path: `assets/${name}`, content: sources.texts.get(name) ?? '' };
                }),
            ],
        };
        const size = Buffer.byteLength(JSON.stringify(output));
        if (size > MAX_OUTPUT_BYTES) {
            return refuse([{ code: 'too_large', message: `The built page has ${size} bytes. At most ${MAX_OUTPUT_BYTES} are possible.` }]);
        }
        return output;
    } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
    }
}

if (import.meta.main) {
    const [input, output] = process.argv.slice(2);
    if (!input || !output) {
        console.error('Usage: artifact-build <input.json> <output.json>');
        process.exit(2);
    }
    const built = await buildArtifact(JSON.parse(fs.readFileSync(input, 'utf8')));
    fs.writeFileSync(output, JSON.stringify(built));
}
