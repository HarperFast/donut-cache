import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { instantiateApp, resolveApp, templateBuildId, type ShellApp, type SourceDefinition } from '../src/app.ts';
import type { OutputDefinition } from '../src/output.ts';
import type { Binder } from '../src/template.ts';
import { settingsWith } from './support/settings.ts';

const source = (id: string): SourceDefinition => ({ id, defaultPolicy: { mode: 'scheduled', ttlSeconds: 60 }, fetch: async () => new Map() });
const binder = (id: string, sourceId: string): Binder => ({ id, source: sourceId, find: () => [], render: () => '' });

const withDirectory = (run: (directory: string) => void): void => {
	const directory = mkdtempSync(join(tmpdir(), 'donut-cache-'));
	try {
		run(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
};

const appIn = (directory: string, overrides: Partial<ShellApp> = {}): ShellApp => ({
	binders: [binder('price', 'prices')],
	sources: [source('prices')],
	templateCode: { files: [directory] },
	...overrides,
});

test('a valid app resolves, keeping binder order for find', () =>
	withDirectory((directory) => {
		writeFileSync(join(directory, 'price.ts'), 'export {}');
		const app = resolveApp(appIn(directory, { binders: [binder('b', 'prices'), binder('a', 'prices')] }), settingsWith());
		assert.deepEqual(app.binderList.map((each) => each.id), ['b', 'a']);
		assert.equal(app.isNotFound('<html></html>', 'https://www.example.com/'), false);
		assert.equal(app.strip.neverShown?.length, 0);
	}));

test('refuses apps that would fail in a request', () =>
	withDirectory((directory) => {
		writeFileSync(join(directory, 'price.ts'), 'export {}');
		const settings = settingsWith();
		assert.throws(() => resolveApp(appIn(directory, { binders: [binder('price', 'missing')] }), settings), /uses source 'missing', which is not defined/);
		assert.throws(() => resolveApp(appIn(directory, { binders: [binder('p', 'prices'), binder('p', 'prices')] }), settings), /binder 'p' is defined twice/);
		assert.throws(() => resolveApp(appIn(directory, { sources: [source('prices'), source('prices')] }), settings), /defined twice/);
		assert.throws(() => resolveApp(appIn(directory, { sources: [source('a:b')] }), settings), /contain no ':'/);
		assert.throws(() => resolveApp(appIn(directory, { sources: [{ ...source('prices'), defaultPolicy: {} as never }] }), settings), /needs defaultPolicy.mode/);
		assert.throws(() => resolveApp(appIn(directory, { templateCode: { files: [] } }), settings), /templateCode.files must list/);
		assert.throws(() => resolveApp(appIn(directory, { templateCode: { files: [join(directory, 'missing')] } }), settings), /cannot be read/);
		assert.throws(() => resolveApp(appIn(directory, { params: [{ name: 'a-b', read: () => null }] }), settings), /must match/);
		assert.throws(() => resolveApp(appIn(directory, { sources: [{ id: 'prices', defaultPolicy: { mode: 'scheduled', ttlSeconds: 60 } }] }), settings), /is scheduled but has no fetch/);
	}));

test('a source that is only pushed or local needs no fetch', () =>
	withDirectory((directory) => {
		writeFileSync(join(directory, 'price.ts'), 'export {}');
		const pushed: SourceDefinition = { id: 'prices', defaultPolicy: { mode: 'pushed', ttlSeconds: 600 } };
		assert.equal(resolveApp(appIn(directory, { sources: [pushed] }), settingsWith()).sources.get('prices'), pushed);
	}));

test('outputs need a unique name, a path of their own and a content type', () =>
	withDirectory((directory) => {
		writeFileSync(join(directory, 'price.ts'), 'export {}');
		const output = (name: string, path: string, contentType = 'application/json'): OutputDefinition => ({ name, path, contentType, render: () => '' });
		const settings = settingsWith();
		const outputs = [output('offers', '/offers'), output('markdown', '/md')];
		assert.deepEqual(resolveApp(appIn(directory, { outputs }), settings).outputs, outputs);
		const refused = (list: OutputDefinition[], pattern: RegExp) => assert.throws(() => resolveApp(appIn(directory, { outputs: list }), settings), pattern);
		refused([output('a', '/a'), output('a', '/b')], /name 'a' must be non-empty and unique/);
		refused([output('a', 'a')], /path must be a path such as \/feed/);
		refused([output('a', '/a/')], /path must be a path/);
		refused([output('a', '/bot')], /overlaps \/bot/);
		refused([output('a', '/bot/feed')], /overlaps \/bot/);
		refused([output('a', '/feed'), output('b', '/feed/x')], /overlaps \/feed/);
		refused([output('a', '/a', '')], /needs a contentType/);
		assert.doesNotThrow(() => resolveApp(appIn(directory, { outputs: [output('a', '/botany')] }), settings), 'a sibling path is not under the mount');
	}));

test("warns about config policies for sources the app doesn't define", () =>
	withDirectory((directory) => {
		writeFileSync(join(directory, 'price.ts'), 'export {}');
		const warnings: string[] = [];
		resolveApp(appIn(directory), settingsWith({ sources: { policies: { pricess: { ttlSeconds: 60 } } } }), (message) => warnings.push(message));
		assert.deepEqual(warnings, ['sources.policies.pricess names no source the app defines']);
	}));

test('global and sticky placeholder patterns lose the flags that would carry state between tests', () =>
	withDirectory((directory) => {
		writeFileSync(join(directory, 'price.ts'), 'export {}');
		const app = resolveApp(appIn(directory, { placeholders: [/!date/g, /x/y, /plain/] }), settingsWith());
		assert.deepEqual(app.placeholders.map((pattern) => pattern.flags), ['', '', '']);
	}));

test('the build id changes with template code, the values baked into slots and the stripping config, and nothing else', () =>
	withDirectory((directory) => {
		mkdirSync(join(directory, 'binders'));
		writeFileSync(join(directory, 'binders', 'price.ts'), 'export const a = 1;');
		const code = { files: [join(directory, 'binders')], values: { defaultZip: '60601' } };
		const id = templateBuildId(code, {});
		assert.equal(templateBuildId(code, {}), id, 'stable');
		assert.notEqual(templateBuildId({ ...code, values: { defaultZip: '10001' } }, {}), id, 'a default copied into slots');
		assert.notEqual(templateBuildId(code, { neverShown: ['.error'] }), id, 'stripping');
		writeFileSync(join(directory, 'binders', 'price.ts'), 'export const a = 2;');
		assert.notEqual(templateBuildId(code, {}), id, 'a binder changed');
		writeFileSync(join(directory, 'binders', 'price.ts'), 'export const a = 1;');
		writeFileSync(join(directory, 'binders', 'new.ts'), '');
		assert.notEqual(templateBuildId(code, {}), id, 'a binder added');
	}));

test('appModule may export the app or a function of appOptions', async () => {
	const app = { binders: [], sources: [], templateCode: { files: ['x'] } };
	assert.equal(await instantiateApp(app, { options: {} }), app);
	assert.equal(await instantiateApp(async ({ options }: { options: Record<string, unknown> }) => ({ ...app, binders: options.binders }), { options: { binders: [] } }).then((made) => made.binders.length), 0);
	await assert.rejects(instantiateApp({ binders: 'x' }, { options: {} }), /shellApp must be an app definition/);
	await assert.rejects(instantiateApp(undefined, { options: {} }), /shellApp must be an app definition/);
});
