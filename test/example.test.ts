import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { instantiateApp, resolveApp } from '../src/app.ts';
import { handleOutput, handleRequest } from '../src/handler.ts';
import { checkBasePolicies } from '../src/policy.ts';
import { purge } from '../src/purge.ts';
import { ShellRuntime } from '../src/runtime.ts';
import { createShellState } from '../src/state.ts';
import { siteResponse } from '../example/fixtureSite.ts';
import * as exampleModule from '../example/src/shell.ts';
import { MemoryStore } from './support/memoryStore.ts';
import { fakeFetch } from './support/runtime.ts';
import { settingsWith } from './support/settings.ts';

// The example app, loaded the way handleApplication loads an appModule, served through the bot handler against the
// example site's files.
const QUEBEC = 'Stores in Quebec close at 17:00 on Friday.';

async function exampleRuntime(failApi = false) {
	const settings = settingsWith({ timeZone: 'America/New_York', appOptions: { apiOrigin: 'https://www.example.com' } });
	const origin = fakeFetch((url) => {
		if (failApi && url.pathname.startsWith('/api/')) throw new TypeError('fetch failed');
		const { status, contentType, body } = siteResponse(url);
		return new Response(body, { status, headers: { 'content-type': contentType } });
	});
	const warnings: string[] = [];
	const metrics: string[][] = [];
	const app = resolveApp(await instantiateApp(exampleModule.shellApp, { options: settings.appOptions }), settings);
	checkBasePolicies(app.sources.values(), settings);
	const store = new MemoryStore();
	const runtime = new ShellRuntime({
		app,
		settings,
		store,
		fetchImpl: origin.fetch,
		logger: { warn: (message) => warnings.push(message), info: () => {} },
		analytics: (_value, metric, ...dimensions) => metrics.push([metric, ...dimensions]),
	});
	store.runtime = runtime;
	// The notice feed has run: the US has no notice, Canada has one.
	const state = createShellState(runtime);
	await state.push('notices', [
		{ key: 'us', data: { text: null } },
		{ key: 'ca', data: { text: QUEBEC } },
	]);
	const headers = (extra: Record<string, string>) =>
		new Headers({ 'x-harper-token': 'edge-secret', 'x-forwarded-host': 'www.example.com', 'x-harper-client': 'GPTBot', ...extra });
	const get = (path: string, extra: Record<string, string> = {}) => handleRequest(runtime, { method: 'GET', url: path, headers: headers(extra) });
	const output = (name: string, path: string, extra: Record<string, string> = {}) =>
		handleOutput(runtime, app.outputs.find((candidate) => candidate.name === name)!, { method: 'GET', url: path, headers: headers(extra) });
	return { runtime, store, origin, warnings, metrics, get, output, state };
}

const bodyOf = (body: string | Buffer | undefined): string => (Buffer.isBuffer(body) ? body.toString('utf8') : (body ?? ''));

test('serves the page with the values the site would write, stripped, and stores it', async () => {
	const { get, origin } = await exampleRuntime();
	const first = await get('/plans.html');
	const html = bodyOf(first.body);
	assert.equal(first.status, 200);
	assert.equal(first.headers.get('x-cache'), 'MISS');
	assert.equal(first.headers.get('x-harper-page-kind'), 'pushed', 'its most dynamic source is the pushed notice');
	assert.equal(first.headers.get('x-harper-client-category'), 'training');
	assert.equal(first.headers.get('x-harper-withheld'), null);
	assert.match(first.headers.get('server-timing') ?? '', /origin;dur=.*data;dur=.*harper;dur=/);
	assert.match(html, /<p class="price-line">Basic costs <span class="plan-price">\$9<\/span> a month\. No contract\.<\/p>/);
	assert.match(html, /Pro costs <span class="plan-price">\$24<\/span> a month/);
	assert.match(html, /<p class="price-date-line">Prices in your region as of December 4, 2026\.<\/p>/);
	assert.doesNotMatch(html, /<script(?! type="application\/ld\+json")|stylesheet|viewport|data-plan|data-default-region|Prices are unavailable|!priceDate|promo code|region-notice/);
	assert.match(html, /"sku":"basic","price":"9.00","priceCurrency":"USD"\},\{"@type":"Offer","sku":"pro","price":"24.00".*"sku":"team","price":"40.00"/);
	assert.match(html, /<link rel="canonical" href="https:\/\/www\.example\.com\/plans\.html">/);
	assert.deepEqual(
		origin.calls.map((call) => call.url),
		['https://www.example.com/plans.html', 'https://www.example.com/api/prices.json?region=us']
	);
	assert.ok(origin.calls.every((call) => call.headers.get('x-harper-origin-fetch') === 'harper-identity'));

	await new Promise((resolve) => setTimeout(resolve, 2));
	const second = await get('/plans.html?utm_source=chatgpt.com');
	assert.equal(second.headers.get('x-cache'), 'HIT');
	assert.equal(bodyOf(second.body), html);
	assert.equal(origin.calls.length, 2, 'the page and its prices came from storage');
});

test('a region parameter chooses the prices; a value the site would show wrongly is withheld with its sentence, and reported', async () => {
	const { get, warnings, metrics } = await exampleRuntime();
	const html = bodyOf((await get('/plans.html?region=ca')).body);
	assert.match(html, /Basic costs <span class="plan-price">\$12<\/span>/);
	// The site would write $32 for a 31.50 price.
	assert.match(html, /<p class="price-line">Cancel any time\.<\/p>/);
	assert.doesNotMatch(html, /Pro costs|\$32|\$31/);
	assert.ok(warnings.includes('Withheld planPrice pro on https://www.example.com/plans.html: the site would show $32, intended $31.50'));
	assert.ok(metrics.some(([metric, component]) => metric === 'donut-site-divergence' && component === 'planPrice pro'));
	const unknownRegion = bodyOf((await get('/plans.html?region=mars')).body);
	assert.match(unknownRegion, /\$9/, 'a region the site would not accept falls back to the page default');
});

test('a promo parameter shows the promo note, and every promo URL shares one rendered copy', async () => {
	const { get } = await exampleRuntime();
	const plain = await get('/plans.html', { 'accept-encoding': 'gzip' });
	const spring = await get('/plans.html?promo=SPRING', { 'accept-encoding': 'gzip' });
	const fall = await get('/plans.html?promo=FALL', { 'accept-encoding': 'gzip' });
	assert.doesNotMatch(gunzipSync(plain.body as Buffer).toString(), /promo code/);
	assert.match(gunzipSync(spring.body as Buffer).toString(), /<p class="promo-note">Your promo code is applied at checkout\.<\/p>/);
	assert.equal(fall.body, spring.body, 'the same compressed bytes: compressed once per content version');
	assert.notEqual(plain.body, spring.body);
});

test('when the price API is down and nothing is stored, the page is served with the prices withheld', async () => {
	const { get, warnings, metrics } = await exampleRuntime(true);
	const response = await get('/plans.html');
	const html = bodyOf(response.body);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('x-harper-withheld'), 'prices');
	assert.match(html, /<p class="price-line">No contract\.<\/p>/);
	assert.match(html, /<p class="price-line">Cancel any time\.<\/p>/);
	assert.doesNotMatch(html, /\$|price-date-line|Prices are unavailable/);
	assert.ok(warnings.some((message) => message.startsWith('Withheld prices us on https://www.example.com/plans.html: load failed')));
	assert.ok(metrics.some(([metric, source]) => metric === 'donut-source-withheld' && source === 'prices'));
});

test("the site's 200 not-found page is served as a 404", async () => {
	const { get } = await exampleRuntime();
	const response = await get('/no-such-page.html');
	assert.equal(response.status, 404);
	// A page fetched in the millisecond a request starts counts as that request's miss.
	await new Promise((resolve) => setTimeout(resolve, 2));
	assert.equal((await get('/no-such-page.html')).headers.get('x-cache'), 'HIT', 'and stored, so bots asking again cost no origin fetch');
});

test('the edge contract is checked before anything is fetched', async () => {
	const { get, origin } = await exampleRuntime();
	assert.equal((await get('/plans.html', { 'x-harper-token': 'wrong' })).status, 403);
	assert.equal((await get('/plans.html', { 'x-forwarded-host': 'evil.example' })).status, 403);
	assert.equal((await get('/plans.html', { 'x-harper-origin-fetch': 'x' })).status, 508);
	assert.equal(origin.calls.length, 0);
});

test('a SourcePolicy row turns a source off without a restart; its values are withheld and the rest is served', async () => {
	const { get, store } = await exampleRuntime();
	store.overrides.set('prices', { mode: 'off' });
	const response = await get('/plans.html');
	assert.equal(response.headers.get('x-harper-page-kind'), 'pushed', 'only the pushed notice is left');
	assert.doesNotMatch(bodyOf(response.body), /\$/);
	assert.match(bodyOf(response.body), /<h1>Plans<\/h1>/);
});

test('a page stored by other template code is refetched on its next request', async () => {
	const { get, store, origin, runtime } = await exampleRuntime();
	await get('/plans.html');
	const stored = store.pages.get('https://www.example.com/plans.html');
	assert.ok(stored);
	stored.value = { ...stored.value, builtWith: 'an older build' };
	const response = await get('/plans.html');
	assert.equal(response.headers.get('x-cache'), 'MISS');
	assert.equal(store.pages.get('https://www.example.com/plans.html')?.value.builtWith, runtime.app.buildId);
	assert.equal(origin.calls.filter((call) => call.url.endsWith('/plans.html')).length, 2);
});

test('purge refetches a page, a source or everything', async () => {
	const { get, runtime, origin } = await exampleRuntime();
	await get('/plans.html');
	await get('/plans.html?region=ca');
	assert.deepEqual(await purge(runtime, { source: 'prices' }), { pages: 0, snapshots: 2 });
	assert.deepEqual(await purge(runtime, { url: 'https://www.example.com/plans.html?utm_source=x' }), { pages: 1, snapshots: 0 });
	assert.deepEqual(await purge(runtime, { all: true }), { pages: 1, snapshots: 2 });
	await assert.rejects(purge(runtime, { url: 'https://evil.example/plans.html' }), /url must be an https URL on www.example.com/);
	await assert.rejects(purge(runtime, { source: 'nope' }), /Unknown source nope/);
	await assert.rejects(purge(runtime, {}), /Send \{ "url"/);
	assert.equal(origin.calls.filter((call) => call.url.includes('/api/')).length, 2 + 2 + 2);
});

test('with validators on, a client that sends back the ETag gets a 304', async () => {
	const { get, runtime } = await exampleRuntime();
	runtime.settings = { ...runtime.settings, validators: true };
	const first = await get('/plans.html');
	const etag = first.headers.get('etag');
	assert.match(etag ?? '', /^W\/"[^"]+"$/);
	const again = await get('/plans.html', { 'if-none-match': etag! });
	assert.equal(again.status, 304);
	assert.equal(again.body, undefined);
	assert.equal((await get('/plans.html?region=ca', { 'if-none-match': etag! })).status, 200, 'other values, another version');
});

test('purge reaches a page group, a URL prefix or a single source key', async () => {
	const { get, runtime, store } = await exampleRuntime();
	runtime.settings = { ...runtime.settings, pageGroups: [{ name: 'plans', pattern: /^\/plans/, timeZone: 'UTC', refreshSeconds: 600 }] };
	await get('/plans.html');
	await get('/plans.html?region=ca');
	await get('/no-such-page.html');
	assert.deepEqual(await purge(runtime, { group: 'plans' }), { pages: 1, snapshots: 0 });
	assert.equal(await store.cachedPage('https://www.example.com/plans.html'), undefined, 'the group page stops being served');
	assert.ok(await store.cachedPage('https://www.example.com/no-such-page.html'), 'other pages stay');
	assert.deepEqual(await purge(runtime, { prefix: 'https://www.example.com/no-such' }), { pages: 1, snapshots: 0 });
	assert.deepEqual(await purge(runtime, { source: 'prices', key: 'ca' }), { pages: 0, snapshots: 1 });
	assert.deepEqual(await purge(runtime, { source: 'prices', key: 'mars' }), { pages: 0, snapshots: 0 }, 'a key with no stored row');
	await assert.rejects(purge(runtime, { group: 'nope' }), /Unknown page group nope/);
	await assert.rejects(purge(runtime, { prefix: 'https://evil.example/' }), /prefix must be an https URL/);
});

test("JSON-LD the app's check rejects is served in its withheld form; the notice pushed for the region is shown", async () => {
	const { get, warnings, metrics } = await exampleRuntime();
	const html = bodyOf((await get('/plans.html?region=ca')).body);
	// Canada has no team plan, so the site would leave its offer at "--".
	assert.match(html, /<script type="application\/ld\+json">\{"@context":"https:\/\/schema.org","@type":"Product","name":"Example Outfitters plans"\}<\/script>/);
	assert.ok(warnings.includes('Withheld productJsonLd on https://www.example.com/plans.html: it rendered a placeholder'));
	assert.ok(metrics.some(([metric, binder]) => metric === 'donut-rendered-placeholder' && binder === 'productJsonLd'));
	assert.match(html, new RegExp(`<p class="region-notice">${QUEBEC}</p>`));
});

test('a pushed notice is served from the next request, and a withdrawn one is withheld', async () => {
	const { get, state } = await exampleRuntime();
	assert.doesNotMatch(bodyOf((await get('/plans.html')).body), /region-notice/);
	await state.push('notices', [{ key: 'us', data: { text: 'Free shipping this week.' } }]);
	assert.match(bodyOf((await get('/plans.html')).body), /<p class="region-notice">Free shipping this week\.<\/p>/);
	await state.push('notices', [{ key: 'us', data: null }]);
	const withdrawn = await get('/plans.html');
	assert.equal(withdrawn.headers.get('x-harper-withheld'), 'notices');
	assert.doesNotMatch(bodyOf(withdrawn.body), /region-notice/);
});

test('the offers output answers JSON from the same stored prices', async () => {
	const { output, origin } = await exampleRuntime();
	const response = await output('offers', '/?region=ca');
	assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
	assert.deepEqual(JSON.parse(bodyOf(response.body)), {
		region: 'ca',
		effectiveDate: '2026-12-04',
		offers: [
			{ plan: 'basic', monthly: 12, currency: 'CAD' },
			{ plan: 'pro', monthly: 31.5, currency: 'CAD' },
		],
	});
	await output('offers', '/?region=ca');
	assert.equal(origin.calls.filter((call) => call.url.includes('region=ca')).length, 1, 'the price file was fetched once and stored');
	assert.equal(JSON.parse(bodyOf((await output('offers', '/')).body)).region, 'us');
});
