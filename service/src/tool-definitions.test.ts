import { execFileSync } from 'child_process';

import { describe, expect, test } from 'bun:test';

import type { LCTool } from './preamble';

import { generatePreamble, generateReplayPreamble, toolDefinitionError } from './preamble';
import { generateBashReplayPreamble } from './preamble-bash';

/** Text that would run if a script took it as code instead of as data. */
const MARKER = 'RAN_AS_CODE';
const hostile: LCTool = {
  name: `lookup"); ${MARKER}() #`,
  description: `Looks things up.\n"""\n${MARKER}()\n"""\nEnds with a backslash \\`,
  parameters: {
    type: 'object',
    properties: {
      city: { type: 'string', description: `"""\n${MARKER}()\n"""` },
      [`when=${MARKER}()`]: { type: 'string', description: 'A name that is not an identifier' },
      'user-id': { type: 'string' },
      from: { type: 'string' },
    },
    required: ['city', 'user-id'],
  },
};

/** What Python sees in a script, without running it: every name used as code, and the functions with their texts. */
function parse(script: string): { names: string[]; functions: Record<string, { doc: string; args: string[]; kwargs: string | null }> } {
  const program = [
    'import ast, json, sys',
    'tree = ast.parse(sys.stdin.read())',
    'names = sorted({n.id for n in ast.walk(tree) if isinstance(n, ast.Name)} | {n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute)})',
    'functions = {f.name: {"doc": ast.get_docstring(f, clean=False), "args": [a.arg for a in f.args.args], "kwargs": f.args.kwarg.arg if f.args.kwarg else None}',
    '             for f in tree.body if isinstance(f, ast.AsyncFunctionDef)}',
    'print(json.dumps({"names": names, "functions": functions}))',
  ].join('\n');
  return JSON.parse(execFileSync('python3', ['-c', program], { input: script, encoding: 'utf8' }));
}

describe('tool names and descriptions enter a generated script as data', () => {
  for (const [mode, generate] of [
    ['blocking', (tools: LCTool[]): string => generatePreamble({ callbackUrl: 'http://x', callbackToken: 't', executionId: 'e', tools })],
    ['replay', (tools: LCTool[]): string => generateReplayPreamble({ executionId: 'e', tools })],
  ] as const) {
    test(`Python, ${mode}: the texts stay texts and every property can be passed`, () => {
      const parsed = parse(generate([hostile]));
      expect(parsed.names).not.toContain(MARKER);
      const stub = parsed.functions[`lookup_${MARKER}_`];
      expect(stub.doc).toContain(hostile.description ?? '');
      expect(stub.doc).toContain(`city (required): """\n${MARKER}()\n"""`);
      expect(stub.args).toEqual(['city']);
      expect(stub.kwargs).toBe('_more');
    });

    test(`Python, ${mode}: a tool with ordinary names keeps its signature`, () => {
      const parsed = parse(generate([{
        name: 'get_weather',
        description: 'Get weather for a city.',
        parameters: { type: 'object', properties: { city: { type: 'string' }, units: { type: 'string' } }, required: ['city'] },
      }]));
      expect(parsed.functions.get_weather).toEqual({ doc: expect.stringContaining('Get weather for a city.'), args: ['city', 'units'], kwargs: null });
    });
  }

  test('bash: a name with a line break stays inside its comment', () => {
    const preamble = generateBashReplayPreamble({ executionId: 'e', tools: [{ name: `lookup\n${MARKER}`, description: 'Looks things up.' }] });
    expect(preamble.split('\n').map(line => line.trim())).not.toContain(MARKER);
    expect(preamble).toContain(`# Original tool name: "lookup\\n${MARKER}"`);
  });
});

describe('what counts as a tool definition', () => {
  test('ordinary definitions pass, whatever their descriptions say', () => {
    expect(toolDefinitionError([hostile, { name: 'bare' }, { name: 'mcp.server-tool', description: null, parameters: { type: 'object' } }])).toBeUndefined();
  });

  test.each([
    ['a missing name', {}],
    ['a name that is not text', { name: 7 }],
    ['an empty name', { name: '' }],
    ['a name with a line break', { name: 'a\nb' }],
    ['a description that is not text', { name: 'a', description: { text: 'x' } }],
    ['parameters that are not an object', { name: 'a', parameters: 'city' }],
    ['a property that is not a schema', { name: 'a', parameters: { properties: { city: 'string' } } }],
    ['a property description that is not text', { name: 'a', parameters: { properties: { city: { description: 5 } } } }],
    ['required names that are not text', { name: 'a', parameters: { required: [1] } }],
    ['something that is not an object', 'tool'],
  ])('%s is refused by position', (_label, tool) => {
    expect(toolDefinitionError([{ name: 'fine' }, tool])).toMatch(/^tools\[1\] is not a tool definition/);
  });
});
