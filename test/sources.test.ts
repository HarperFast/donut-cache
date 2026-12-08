import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SourceDefinition, SourceRequest } from '../src/app.ts';
import { localDate, lastDailyTime } from '../src/schedule.ts';
import { fetchShared, loadPageShell, loadSnapshot, type SourceContext } from '../src/sources.ts';
import type { SourceSnapshot } from '../src/store.ts';
import type { Binder } from '../src/template.ts';
import { fakeFetch, html, json, testRuntime } from './support/runtime.ts';

const priceBinder: Binder = {
	id: 'price',
	source: 'prices',
	find: (root) => root.querySelectorAll('.price').map((element) => ({ element, binder: 'price', source: 'prices', key: 'us', params: {} })),
	render: (slot) => `<span>${slot.key}</span>`,
};

const prices = (fetchImpl: SourceDefinition['fetch'], extra: Partial<SourceDefinition> = {}): SourceDefinition => ({
	id: 'prices',
	defaultPolicy: { mode: 'scheduled', ttlSeconds: 3600 },
	fetch: fetchImpl,
	...extra,
});

test('a page is stored as segments and slots, stripped, and tagged with the build id', async () => {
	const origin = fakeFetch(() => html('<html><body><p>Price <span class="price" data-x="1">$--</span></p><script>x()</script></body></html>'));
	const { runtime } = testRuntime({ binders: [priceBinder], sources: [prices(async () => new Map())] }, {}, origin.fetch);
	const context: SourceContext = {};
	const shell = await loadPageShell(runtime, 'https://www.example.com/a.html', context);
	assert.equal(shell.status, 200);
	assert.deepEqual(shell.sources, ['prices']);
	assert.equal(shell.builtWith, runtime.app.buildId);
	assert.deepEqual(shell.template?.segments, ['<html><body><p>Price ', '</p></body></html>']);
	assert.equal(context.expiresAt, shell.fetchedAt + 86400 * 1000);
	assert.equal(origin.calls[0].headers.get('x-harper-origin-fetch'), 'harper-identity');
});

test("the app's not-found check stores a 200 not-found page as a 404, refreshed on the not-found schedule", async () => {
	const origin = fakeFetch(() => html('<html><head><link rel="canonical" href="/gone.html"></head></html>'));
	const { runtime } = testRuntime({ isNotFound: (page) => page.includes('/gone.html') }, { pages: { notFoundRefreshSeconds: 60 } }, origin.fetch);
	const context: SourceContext = {};
	const shell = await loadPageShell(runtime, 'https://www.example.com/missing.html', context);
	assert.equal(shell.status, 404);
	assert.equal(shell.template, null);
	assert.equal(context.expiresAt, shell.fetchedAt + 60_000);
});

test('other origin answers pass through and are not stored', async () => {
	// Fresh responses, not clones: cancelling one branch of a cloned body waits for the other branch.
	for (const [response, status] of [
		[() => new Response('', { status: 302, headers: { location: '/b.html' } }), 302],
		[() => json({}), 502],
		[() => new Response('', { status: 500 }), 500],
	] as const) {
		const { runtime } = testRuntime({}, {}, fakeFetch(response).fetch);
		const context: SourceContext = {};
		assert.equal((await loadPageShell(runtime, 'https://www.example.com/a.html', context)).status, status);
		assert.equal(context.noCacheStore, true);
	}
});

test('a page off the origin hosts is never fetched', async () => {
	const origin = fakeFetch(() => html(''));
	const { runtime } = testRuntime({}, {}, origin.fetch);
	await assert.rejects(loadPageShell(runtime, 'https://evil.example/a.html', {}), /Not a page Harper serves/);
	assert.equal(origin.calls.length, 0);
});

test('a scheduled snapshot carries its version and expiry, and a scheduled fetch gets the retrying client', async () => {
	let request: SourceRequest | undefined;
	const { runtime } = testRuntime({ sources: [prices(async (keys, req) => ((request = req), new Map(keys.map((key) => [key, { price: 9 }]))))] });
	const context: SourceContext = {};
	const snapshot = await loadSnapshot(runtime, 'prices:us', context);
	assert.deepEqual(snapshot.data, { price: 9 });
	assert.equal(snapshot.expiresAt, snapshot.fetchedAt + 3_600_000);
	assert.equal(context.expiresAt, snapshot.expiresAt);
	assert.equal(context.lastModified, snapshot.fetchedAt);
	assert.equal(request?.live, false);
	assert.equal(request?.policy.mode, 'scheduled');
	assert.equal(request?.policy.timeZone, 'UTC');
});

test('an unchanged snapshot is not marked newer, so Harper does not replicate it', async () => {
	const { runtime } = testRuntime({ sources: [prices(async (keys) => new Map(keys.map((key) => [key, { price: 9 }])))] });
	const first = await loadSnapshot(runtime, 'prices:us', {});
	const context: SourceContext = { replacingRecord: first };
	await loadSnapshot(runtime, 'prices:us', context);
	assert.equal(context.lastModified, undefined);
});

test('data not yet current for its daily time is checked again after retrySeconds', async (t) => {
	const zone = 'America/New_York';
	const now = Date.parse('2026-12-04T15:00:00Z'); // 10:00 New York, after a 09:00 refresh
	t.mock.timers.enable({ apis: ['Date'], now });
	const daily = prices(async (keys) => new Map(keys.map((key) => [key, { effectiveDate: key }])), {
		defaultPolicy: { mode: 'scheduled', refreshAt: '09:00', retryUnchanged: true },
		isCurrent: (data, at, policy) => (data as { effectiveDate: string }).effectiveDate >= localDate(lastDailyTime(at, policy.refreshAt!, policy.timeZone), policy.timeZone),
	});
	const { runtime } = testRuntime({ sources: [daily] }, { timeZone: zone, sources: { retrySeconds: 120 } });
	assert.equal((await loadSnapshot(runtime, 'prices:2026-12-03', {})).expiresAt, now + 120_000, "yesterday's file: check again soon");
	assert.equal((await loadSnapshot(runtime, 'prices:2026-12-04', {})).expiresAt, Date.parse('2026-12-05T14:00:00Z'), "today's file: tomorrow at 09:00");
});

test('only scheduled sources are stored, and an empty answer is not data', async () => {
	const { runtime, store } = testRuntime({ sources: [prices(async () => new Map()), { id: 'cards', defaultPolicy: { mode: 'perRequest' }, fetch: async () => new Map() }] });
	await assert.rejects(loadSnapshot(runtime, 'cards:x', {}), /cards is perRequest, not stored/);
	await assert.rejects(loadSnapshot(runtime, 'prices:us', {}), /returned no data for us/);
	await assert.rejects(loadSnapshot(runtime, 'nope:x', {}), /Unknown source nope/);
	await assert.rejects(loadSnapshot(runtime, 'no-colon', {}), /Not a source snapshot id/);
	store.overrides.set('prices', { mode: 'off' });
	await assert.rejects(loadSnapshot(runtime, 'prices:us', {}), /prices is off/);
});

test('simultaneous per-request fetches for the same keys share one call, on the live client', async () => {
	let calls = 0;
	let live: boolean | undefined;
	const cards: SourceDefinition = {
		id: 'cards',
		defaultPolicy: { mode: 'perRequest' },
		fetch: async (keys, request) => {
			calls++;
			live = request.live;
			await new Promise((resolve) => setTimeout(resolve, 5));
			return new Map(keys.map((key) => [key, key]));
		},
	};
	const { runtime } = testRuntime({ sources: [cards] });
	const policy = await runtime.policies.policyOf('cards');
	const [a, b] = await Promise.all([fetchShared(runtime, 'cards', ['k1', 'k2'], policy), fetchShared(runtime, 'cards', ['k1', 'k2'], policy)]);
	assert.equal(a, b);
	assert.equal(calls, 1);
	assert.equal(live, true);
	await fetchShared(runtime, 'cards', ['k1', 'k2'], policy);
	assert.equal(calls, 2, 'nothing is kept once the call settles');
});

test('a live fetch, which a bot waits on, gets one attempt; a scheduled fetch retries', async () => {
	let calls = 0;
	const failing = fakeFetch(() => {
		calls++;
		throw new TypeError('fetch failed');
	});
	const { runtime } = testRuntime({}, { origin: { retries: 2 } }, failing.fetch);
	await assert.rejects(runtime.http(true).json('https://www.example.com/api.json'));
	assert.equal(calls, 1);
	calls = 0;
	await assert.rejects(runtime.http(false).json('https://www.example.com/api.json'));
	assert.equal(calls, 3);
});

test('sources reach only https URLs on originHosts and sourceHosts, so the identity header goes nowhere else', async () => {
	const origin = fakeFetch(() => json({ ok: true }));
	const { runtime } = testRuntime({}, { sourceHosts: ['api.example.com'] }, origin.fetch);
	const http = runtime.http(false);
	assert.deepEqual(await http.json('https://www.example.com/a.json'), { ok: true });
	assert.deepEqual(await http.json('https://api.example.com/b.json'), { ok: true });
	for (const url of ['https://evil.example/c.json', 'http://api.example.com/c.json', 'https://user:pw@api.example.com/c.json', 'https://api.example.com:8443/c.json', 'not a url']) {
		await assert.rejects(http.json(url), /Sources may fetch only https URLs/, url);
	}
	assert.equal(origin.calls.length, 2);
	assert.ok(origin.calls.every((call) => call.headers.get('x-harper-origin-fetch') === 'harper-identity'));
});

test('a form request is a POST, and HTML-escaped JSON is unescaped', async () => {
	const origin = fakeFetch(() => new Response('{&quot;tier&quot;:&quot;Under $5,000 &amp; more&quot;}'));
	const { runtime } = testRuntime({}, {}, origin.fetch);
	const answer = await runtime.http(false).json('https://www.example.com/rates', { form: new URLSearchParams({ a: '1' }), htmlEscaped: true });
	assert.deepEqual(answer, { tier: 'Under $5,000 & more' });
	assert.equal(origin.calls[0].method, 'POST');
	assert.match(origin.calls[0].headers.get('content-type') ?? '', /application\/x-www-form-urlencoded/);
});

test('settings replaced while running take effect for the next fetch', async () => {
	const origin = fakeFetch(() => json({}));
	const { runtime } = testRuntime({}, {}, origin.fetch);
	await assert.rejects(runtime.http(false).json('https://api.example.com/a.json'), /Sources may fetch only/);
	runtime.settings = { ...runtime.settings, sourceHosts: new Set(['api.example.com']) };
	assert.deepEqual(await runtime.http(false).json('https://api.example.com/a.json'), {});
});

test('memory store sanity: a failed refresh returns the last good snapshot', async () => {
	let fail = false;
	const { store } = testRuntime({ sources: [prices(async (keys) => (fail ? Promise.reject(new Error('down')) : new Map(keys.map((key) => [key, 1]))))] });
	const first = (await store.snapshot('prices:us')) as SourceSnapshot;
	first.expiresAt = 0;
	fail = true;
	assert.equal(await store.snapshot('prices:us'), first);
});

test("a page's expiry follows its page group and, where the group says so, the origin's max-age", async () => {
	const origin = fakeFetch((url) => {
		const response = html('<html><body><p>ok</p></body></html>');
		if (url.pathname.startsWith('/live/')) response.headers.set('cache-control', 'public, max-age=600');
		return response;
	});
	const { runtime } = testRuntime({}, { pages: { groups: [{ name: 'rates', match: '^/rates/', refreshSeconds: 3600 }, { name: 'live', match: '^/live/', originMaxAge: { min: 60, max: 3600 } }] } }, origin.fetch);
	const expiryOf = async (path: string) => {
		const context: SourceContext = {};
		const shell = await loadPageShell(runtime, `https://www.example.com${path}`, context);
		return (context.expiresAt ?? 0) - shell.fetchedAt;
	};
	assert.equal(await expiryOf('/rates/cd.html'), 3_600_000);
	assert.equal(await expiryOf('/live/now.html'), 600_000);
	assert.equal(await expiryOf('/about.html'), 86_400_000);
});
