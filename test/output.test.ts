import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activateRuntime } from '../src/active.ts';
import type { SourceDefinition } from '../src/app.ts';
import { handleOutput } from '../src/handler.ts';
import type { OutputDefinition } from '../src/output.ts';
import { createShellState, shellState } from '../src/state.ts';
import { escapeHtml, type Binder } from '../src/template.ts';
import { fakeFetch, html, testRuntime } from './support/runtime.ts';

const notices: SourceDefinition = { id: 'notices', defaultPolicy: { mode: 'pushed', ttlSeconds: 600 } };
const noticeBinder: Binder = {
	id: 'notice',
	source: 'notices',
	find: (root) => root.querySelectorAll('.notice').map((element) => ({ element, binder: 'notice', source: 'notices', key: '{region}', params: {} })),
	render: (_slot, data) => `<p class="notice">${data === undefined ? '' : escapeHtml(String(data))}</p>`,
};
const region = { name: 'region', read: (query: URLSearchParams) => query.get('region'), default: 'us' };

const noticeFeed: OutputDefinition = {
	name: 'notices',
	path: '/notices',
	contentType: 'application/json',
	async render(context) {
		const key = context.param('region') ?? 'us';
		const page = await context.page();
		const values = await context.values('notices', [key]);
		return JSON.stringify({ url: context.url, region: key, notice: values.get(key) ?? null, status: page.status, html: page.html });
	},
};

function outputRuntime(options: Record<string, unknown> = {}) {
	const origin = fakeFetch((url) => (url.pathname === '/plans.html' ? html('<html><body><p class="notice">Loading</p></body></html>') : html('', 404)));
	const test = testRuntime({ binders: [noticeBinder], sources: [notices], params: [region], outputs: [noticeFeed] }, options, origin.fetch);
	const get = (output: OutputDefinition, url: string, headers: Record<string, string> = {}) =>
		handleOutput(test.runtime, output, {
			method: 'GET',
			url,
			headers: new Headers({ 'x-harper-token': 'edge-secret', 'x-forwarded-host': 'www.example.com', 'x-harper-client': 'GPTBot', ...headers }),
		});
	return { ...test, origin, get, state: createShellState(test.runtime) };
}

const bodyOf = (body: string | Buffer | undefined): string => (Buffer.isBuffer(body) ? body.toString('utf8') : (body ?? ''));

test('an output answers under the request contract, built from the pages and values it reads', async () => {
	const { get, state, metrics } = outputRuntime();
	assert.equal((await get(noticeFeed, '/plans.html', { 'x-harper-token': 'wrong' })).status, 403);
	await state.push('notices', [{ key: 'ca', data: 'Closed Friday' }]);
	const response = await get(noticeFeed, '/plans.html?region=ca');
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('content-type'), 'application/json');
	assert.equal(response.headers.get('x-harper-output'), 'notices');
	assert.equal(response.headers.get('x-harper-client-category'), 'training');
	assert.deepEqual(JSON.parse(bodyOf(response.body)), {
		url: 'https://www.example.com/plans.html',
		region: 'ca',
		notice: 'Closed Friday',
		status: 200,
		html: '<html><body><p class="notice">Closed Friday</p></body></html>',
	});
	assert.ok(metrics.some(([, metric, name, client, status]) => metric === 'donut-output' && name === 'notices' && client === 'GPTBot' && status === '200'));
});

test("an output's body is identified by what it read: a pushed change is a new ETag, the same reads a 304", async () => {
	const { get, state } = outputRuntime({ validators: true });
	await state.push('notices', [{ key: 'ca', data: 'Closed Friday' }]);
	const first = await get(noticeFeed, '/plans.html?region=ca');
	const etag = first.headers.get('etag') ?? '';
	assert.match(etag, /^W\/"\S+"$/);
	assert.equal((await get(noticeFeed, '/plans.html?region=ca', { 'if-none-match': etag })).status, 304);
	assert.notEqual((await get(noticeFeed, '/plans.html?region=us')).headers.get('etag'), etag, 'another region read other values');
	await state.push('notices', [{ key: 'ca', data: 'Open Friday' }]);
	const changed = await get(noticeFeed, '/plans.html?region=ca', { 'if-none-match': etag });
	assert.equal(changed.status, 200);
	assert.match(bodyOf(changed.body), /Open Friday/);
});

test('withheld values are named; an error with a 4xx statusCode is answered as it says, any other is logged and hidden', async () => {
	const { get, warnings } = outputRuntime();
	const missing = await get(noticeFeed, '/plans.html?region=mx');
	assert.equal(missing.headers.get('x-harper-withheld'), 'notices');
	assert.equal(JSON.parse(bodyOf(missing.body)).notice, null);

	const failing = (error: unknown): OutputDefinition => ({
		...noticeFeed,
		render: () => {
			throw error;
		},
	});
	const notFound = await get(failing(Object.assign(new Error('No such plan'), { statusCode: 404 })), '/x');
	assert.deepEqual([notFound.status, bodyOf(notFound.body)], [404, 'No such plan\n']);
	const broken = await get(failing(new Error('secret detail')), '/x');
	assert.deepEqual([broken.status, bodyOf(broken.body)], [500, 'Output failed\n']);
	const undeclared = await get({ ...noticeFeed, render: (context) => String(context.param('zip')) }, '/x');
	assert.equal(undeclared.status, 500);
	const noPage = await get({ ...noticeFeed, render: async (context) => String((await context.page('https://evil.example/')).status) }, '/x');
	assert.equal(noPage.status, 400, "a page off the origin hosts is the request's fault");
	assert.deepEqual(warnings, ['Withheld notices mx on https://www.example.com/plans.html: no data'], 'the filled page reports what it withheld');
});

test('the state API fills a page the way it is served, and is available once the plugin runs', async () => {
	const { runtime, state } = outputRuntime();
	await state.push('notices', [{ key: 'us', data: 'Hello' }]);
	const page = await state.page('https://www.example.com/plans.html?utm_source=x');
	assert.deepEqual([page.status, page.html], [200, '<html><body><p class="notice">Hello</p></body></html>'], 'the default region, and no tracking parameter');
	assert.equal((await state.page('https://www.example.com/plans.html', { region: 'ca' })).html, '<html><body><p class="notice"></p></body></html>');
	const gone = await state.page('https://www.example.com/gone.html');
	assert.deepEqual([gone.status, gone.html], [404, null]);
	await assert.rejects(state.page('https://evil.example/plans.html'), /Not a page Harper serves/);
	await assert.rejects(state.values('nope', ['a']), /Unknown source nope/);

	activateRuntime(undefined);
	assert.throws(() => shellState(), /not running on this worker/);
	activateRuntime(runtime);
	try {
		assert.equal((await shellState().values('notices', ['us'])).values.get('us'), 'Hello');
	} finally {
		activateRuntime(undefined);
	}
});

test("an output that reads the client is versioned by it, so one client's body is never served to another", async () => {
	const { get } = outputRuntime({ validators: true });
	const byClient: OutputDefinition = { name: 'by-client', path: '/by-client', contentType: 'text/plain', render: (context) => context.client.name };
	const first = await get(byClient, '/plans.html');
	const other = await get(byClient, '/plans.html', { 'x-harper-client': 'ClaudeBot' });
	assert.equal(bodyOf(other.body), 'ClaudeBot');
	assert.notEqual(other.headers.get('etag'), first.headers.get('etag'));
	assert.equal((await get(byClient, '/plans.html', { 'if-none-match': first.headers.get('etag') ?? '' })).status, 304);
});
