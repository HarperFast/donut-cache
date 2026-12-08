import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyClient } from '../src/client.ts';
import { handleRequest } from '../src/handler.ts';
import { loadPageShell } from '../src/sources.ts';
import { fakeFetch, html, testRuntime } from './support/runtime.ts';
import { settingsWith } from './support/settings.ts';

const GROUPS = { pages: { groups: [{ name: 'plans', match: '^/plans', refreshSeconds: 3600 }] } };

test("a page's label is the app's metricPage, else its page group, else 'other'", () => {
	const { runtime } = testRuntime({}, GROUPS);
	assert.equal(runtime.pageLabel('https://www.example.com/plans/basic.html'), 'plans');
	assert.equal(runtime.pageLabel('https://www.example.com/about.html'), 'other');
	const label = (metricPage: (url: string) => string) => testRuntime({ metricPage }, GROUPS).runtime.pageLabel('https://www.example.com/plans/basic.html');
	assert.equal(label((url) => (url.endsWith('basic.html') ? 'basic' : 'other')), 'basic');
	const path = `/personal/plans/${'premium-'.repeat(13)}comparison.html`;
	assert.equal(path.length, 135);
	assert.equal(label(() => path), path, 'a page label may be a long path');
	assert.equal(label(() => 'x'.repeat(256)), 'x'.repeat(256));
	assert.equal(label(() => 'x'.repeat(257)), 'other', 'too long for a page label');
	assert.equal(label(() => 'tab\there'), 'other', 'not printable');
	assert.equal(
		label(() => {
			throw new Error('bug');
		}),
		'other'
	);
});

test('page group names may be as long as any page label; client labels stay short', () => {
	const name = 'g'.repeat(200);
	const { runtime } = testRuntime({}, { pages: { groups: [{ name, match: '^/plans', refreshSeconds: 3600 }] } });
	assert.equal(runtime.pageLabel('https://www.example.com/plans/basic.html'), name);
	assert.throws(() => settingsWith({ pages: { groups: [{ name: 'g'.repeat(257), match: '^/plans', refreshSeconds: 3600 }] } }), /1 to 256 characters/);
	const device = classifyClient({ header: () => null }, settingsWith(), (_r, fallback) => ({ ...fallback, device: 'd'.repeat(65) })).device;
	assert.equal(device, 'unknown');
});

test("an app's classifier may add a device; an unusable one is 'unknown', and none adds nothing", () => {
	const settings = settingsWith();
	const request = { header: () => null };
	assert.deepEqual(classifyClient(request, settings, (_r, fallback) => ({ ...fallback, device: 'mobile' })), { name: 'unknown', category: 'other', device: 'mobile' });
	assert.equal(classifyClient(request, settings, (_r, fallback) => ({ ...fallback, device: '' })).device, 'unknown');
	assert.equal('device' in classifyClient(request, settings, (_r, fallback) => fallback), false);
});

test('every page fetch from the origin is timed with its page label and outcome', async () => {
	const outcomes: Record<string, () => Response> = {
		'/plans/ok.html': () => html('<html><body>ok</body></html>'),
		'/plans/gone.html': () => html('', 404),
		'/plans/busy.html': () => html('', 503),
		'/plans/down.html': () => {
			throw new TypeError('fetch failed');
		},
		'/plans/slow.html': () => {
			throw new DOMException('timed out', 'TimeoutError');
		},
	};
	const origin = fakeFetch((url) => outcomes[url.pathname]());
	const { runtime, metrics } = testRuntime({}, { ...GROUPS, origin: { retries: 0 } }, origin.fetch);
	for (const path of Object.keys(outcomes)) await loadPageShell(runtime, `https://www.example.com${path}`, {}).catch(() => {});
	assert.deepEqual(
		metrics.filter(([, metric]) => metric === 'donut-origin').map(([value, , ...dimensions]) => (assert.ok(value >= 0), dimensions)),
		[
			['plans', '200'],
			['plans', '404'],
			['plans', '503'],
			['plans', 'error'],
			['plans', 'timeout'],
		]
	);
});

test('a response is counted by page label, client and cache, and by device when the app gives one', async () => {
	const origin = fakeFetch(() => html('<html><body>ok</body></html>'));
	const { runtime, metrics } = testRuntime({ classify: (request, fallback) => ({ ...fallback, device: request.header('x-device') ?? 'desktop' }) }, GROUPS, origin.fetch);
	const get = (path: string) =>
		handleRequest(runtime, {
			method: 'GET',
			url: path,
			headers: new Headers({ 'x-harper-token': 'edge-secret', 'x-forwarded-host': 'www.example.com', 'x-harper-client': 'GPTBot', 'x-device': 'mobile' }),
		});
	await get('/plans/basic.html');
	await new Promise((resolve) => setTimeout(resolve, 2));
	await get('/plans/basic.html');
	const of = (name: string) => metrics.filter(([, metric]) => metric === name).map(([, , ...dimensions]) => dimensions);
	assert.deepEqual(of('donut-response'), [
		['plans', 'GPTBot', 'MISS'],
		['plans', 'GPTBot', 'HIT'],
	]);
	assert.deepEqual(of('donut-response-by-device'), [
		['plans', 'mobile', 'MISS'],
		['plans', 'mobile', 'HIT'],
	]);
	assert.deepEqual(of('donut-response-by-category')[0], ['training', 'static', 'MISS'], 'the page kind stays in the category metric');
});

test('a recorder that throws fails neither the page fill nor the response', async () => {
	const origin = fakeFetch(() => html('<html><body>ok</body></html>'));
	const { runtime, metrics, warnings } = testRuntime({}, GROUPS, origin.fetch);
	metrics.push = () => {
		throw new Error('analytics table unavailable');
	};
	const response = await handleRequest(runtime, {
		method: 'GET',
		url: '/plans/basic.html',
		headers: new Headers({ 'x-harper-token': 'edge-secret', 'x-forwarded-host': 'www.example.com' }),
	});
	assert.equal(response.status, 200);
	assert.deepEqual(warnings, []);
});
