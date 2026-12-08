import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contentVersion, hasPlaceholder, renderPage, resolvePageData, type SourceAccess, type SourcePolicy } from '../src/pageData.ts';
import { RequestParams } from '../src/params.ts';
import type { Binder, PageTemplate, SlotSpec } from '../src/template.ts';

const slot = (source: string, key: string, extra: Partial<SlotSpec> = {}): SlotSpec => ({
	binder: source,
	source,
	key,
	tag: 'span',
	attributes: [],
	innerHtml: '',
	fallbackHtml: '<span></span>',
	params: {},
	...extra,
});

const template = (...slots: SlotSpec[]): PageTemplate => ({
	segments: Array(slots.length + 1).fill(''),
	slots,
	sources: [...new Set(slots.map((s) => s.source))],
});

const NOW = 10_000_000;
const URL_A = 'https://www.example.com/a.html';

const access = (policies: Record<string, SourcePolicy>, overrides: Partial<SourceAccess> = {}): SourceAccess => ({
	policy: (source) => policies[source],
	scheduled: async (source, key) => ({ data: `${source}:${key}`, fetchedAt: NOW - 1000, version: 'v1', expiresAt: NOW + 60_000 }),
	perRequest: async (_source, keys) => new Map(keys.map((key) => [key, { apr: '17.99' }])),
	pushed: async (source, key, policy) => ({ data: `${source}:${key}`, fetchedAt: NOW - 1000, version: 'p1', expiresAt: NOW - 1000 + policy.ttlSeconds * 1000 }),
	...overrides,
});

const scheduled: SourcePolicy = { mode: 'scheduled', ttlSeconds: 60, refreshAt: null, retryUnchanged: false, staleSeconds: 900, timeZone: 'UTC' };
const perRequest: SourcePolicy = { ...scheduled, mode: 'perRequest', ttlSeconds: 0, staleSeconds: 0 };
const local: SourcePolicy = { ...perRequest, mode: 'local' };

const zipcode = { name: 'zipcode', read: (query: URLSearchParams) => query.get('zipcode') };
const promo = { name: 'promo', read: (query: URLSearchParams) => query.get('promo'), version: (value: string | null) => (value ? 'yes' : 'no') };
const params = new RequestParams([zipcode, promo]);

test('a page with no slots is static and keeps a stable version', async () => {
	const data = await resolvePageData(template(), access({}), NOW);
	assert.equal(data.kind, 'static');
	assert.equal(contentVersion(URL_A, 1, data), contentVersion(URL_A, 1, await resolvePageData(template(), access({}), NOW)));
	assert.notEqual(contentVersion(URL_A, 1, data), contentVersion(URL_A, 2, data), 'a refetched page gets a new content version');
});

test('scheduled sources make a page scheduled', async () => {
	const data = await resolvePageData(template(slot('mortgage', 'purchase')), access({ mortgage: scheduled }), NOW);
	assert.equal(data.kind, 'scheduled');
	assert.equal(data.values.get('mortgage')?.get('purchase'), 'mortgage:purchase');
});

test('any per-request source makes the page per-request, and the content version follows the values', async () => {
	const page = template(slot('mortgage', 'purchase'), slot('cardApr', 'k1'));
	const data = await resolvePageData(page, access({ mortgage: scheduled, cardApr: perRequest }), NOW);
	assert.equal(data.kind, 'perRequest');
	const changed = await resolvePageData(
		page,
		access({ mortgage: scheduled, cardApr: perRequest }, { perRequest: async (_s, keys) => new Map(keys.map((k) => [k, { apr: '18.24' }])) }),
		NOW
	);
	assert.notEqual(contentVersion(URL_A, 1, data), contentVersion(URL_A, 1, changed));
});

test('a per-request fetch is told the policy it runs under', async () => {
	const seen: SourcePolicy[] = [];
	await resolvePageData(template(slot('cardApr', 'k1')), access({ cardApr: perRequest }, { perRequest: async (_s, keys, policy) => (seen.push(policy), new Map()) }), NOW);
	assert.deepEqual(seen, [perRequest]);
});

test('switching a per-request source to scheduled is a policy change only', async () => {
	const data = await resolvePageData(template(slot('cardApr', 'k1')), access({ cardApr: { ...scheduled, ttlSeconds: 21600 } }), NOW);
	assert.equal(data.kind, 'scheduled');
});

test('an "off" source gives its slots no data and does not count as dynamic', async () => {
	const data = await resolvePageData(template(slot('cardApr', 'k1')), access({ cardApr: { ...perRequest, mode: 'off' } }), NOW);
	assert.equal(data.kind, 'static');
	assert.equal(data.values.size, 0);
});

test('values stale past their due refresh, missing or failing to load are withheld, and the rest of the page keeps its values', async () => {
	const page = template(slot('mortgage', 'purchase'), slot('cdRates', '60601'));
	const policies = { mortgage: scheduled, cdRates: scheduled };
	const fresh = await resolvePageData(page, access(policies), NOW);
	const cases: [string, Partial<SourceAccess>][] = [
		['more than 900s past its refresh', { scheduled: async (s, k) => (s === 'mortgage' ? { data: 1, fetchedAt: NOW - 86_400_000, version: 'v', expiresAt: NOW - 901_000 } : { data: k, fetchedAt: NOW, version: 'c', expiresAt: NOW + 1 }) }],
		['no data', { scheduled: async (s, k) => (s === 'mortgage' ? undefined : { data: k, fetchedAt: NOW, version: 'c', expiresAt: NOW + 1 }) }],
		['load failed: down', { scheduled: async (s, k) => (s === 'mortgage' ? Promise.reject(new Error('down')) : { data: k, fetchedAt: NOW, version: 'c', expiresAt: NOW + 1 }) }],
	];
	for (const [reason, overrides] of cases) {
		const data = await resolvePageData(page, access(policies, overrides), NOW);
		assert.deepEqual(data.withheld, [{ source: 'mortgage', key: 'purchase', reason }]);
		assert.equal(data.values.get('mortgage')?.has('purchase'), false);
		assert.equal(data.values.get('cdRates')?.get('60601'), '60601');
		assert.notEqual(contentVersion(URL_A, 1, data), contentVersion(URL_A, 1, fresh), 'a page with withheld values is a different body');
	}
	const failing = await resolvePageData(template(slot('cardApr', 'k1')), access({ cardApr: perRequest }, { perRequest: async () => Promise.reject(new Error('down')) }), NOW);
	assert.deepEqual(failing.withheld, [{ source: 'cardApr', key: null, reason: 'fetch failed: down' }]);
	assert.equal(failing.values.has('cardApr'), false);
});

test('request parameters choose slot keys, falling back to the page default and then the declared default', async () => {
	const page = template(slot('deposit', 'cd:{zipcode}', { params: { default_zipcode: '60601' } }));
	const seen: string[] = [];
	const recording = access({ deposit: scheduled }, { scheduled: async (_s, key) => (seen.push(key), { data: key, fetchedAt: NOW, version: key, expiresAt: NOW + 1 }) });
	const byDefault = await resolvePageData(page, recording, NOW, { zipcode: null, promo: null }, params);
	const byZip = await resolvePageData(page, recording, NOW, { zipcode: '90210', promo: null }, params);
	assert.deepEqual(seen, ['cd:60601', 'cd:90210']);
	assert.deepEqual(byZip.slotKeys, ['cd:90210']);
	assert.notEqual(contentVersion(URL_A, 1, byDefault), contentVersion(URL_A, 1, byZip), 'each ZIP gets its own content version and compressed copy');

	const withAppDefault = new RequestParams([{ ...zipcode, default: '10001' }]);
	const noPageDefault = template(slot('deposit', 'cd:{zipcode}'));
	assert.deepEqual((await resolvePageData(noPageDefault, recording, NOW, { zipcode: null }, withAppDefault)).slotKeys, ['cd:10001']);
	assert.deepEqual((await resolvePageData(page, recording, NOW, { zipcode: null }, withAppDefault)).slotKeys, ['cd:60601'], "the page's own default wins");
});

test('a local source needs no fetch: its version is the resolved key, and the page stays static', async () => {
	const zipText = slot('params', '{zipcode}', { params: { default_zipcode: '60601' } });
	const failing = access({ params: local }, { scheduled: async () => Promise.reject(new Error('should not fetch')) });
	const byDefault = await resolvePageData(template(zipText), failing, NOW, {}, params);
	const byZip = await resolvePageData(template(zipText), failing, NOW, { zipcode: '90210', promo: null }, params);
	assert.equal(byDefault.kind, 'static');
	assert.deepEqual(byZip.slotKeys, ['90210']);
	assert.notEqual(contentVersion(URL_A, 1, byDefault), contentVersion(URL_A, 1, byZip));
});

test('a slot that reads a parameter gets a content version per its version, and render sees only what it reads', async () => {
	const banner = slot('offers', 'checking:{zipcode}', { params: { default_zipcode: '60601' }, reads: ['promo'] });
	const policies = { offers: scheduled };
	const plain = await resolvePageData(template(banner), access(policies), NOW, { zipcode: null, promo: null }, params);
	const spring = await resolvePageData(template(banner), access(policies), NOW, { zipcode: null, promo: 'SPRING' }, params);
	const fall = await resolvePageData(template(banner), access(policies), NOW, { zipcode: null, promo: 'FALL' }, params);
	assert.notEqual(contentVersion(URL_A, 1, plain), contentVersion(URL_A, 1, spring));
	assert.equal(contentVersion(URL_A, 1, spring), contentVersion(URL_A, 1, fall), 'promo declares that only its presence matters');

	const seen: unknown[] = [];
	const binder: Binder = { id: 'offers', source: 'offers', find: () => [], render: (_s, _d, _k, request) => (seen.push(request), '') };
	renderPage(template(banner), spring, new Map([['offers', binder]]));
	renderPage(template(slot('offers', 'checking:{zipcode}')), spring, new Map([['offers', binder]]));
	assert.deepEqual(seen, [{ promo: 'SPRING' }, {}], 'a slot that declares no reads sees no parameters');

	const unaffected = template(slot('offers', 'checking:{zipcode}'));
	assert.equal(
		contentVersion(URL_A, 1, await resolvePageData(unaffected, access(policies), NOW, { zipcode: null, promo: null }, params)),
		contentVersion(URL_A, 1, await resolvePageData(unaffected, access(policies), NOW, { zipcode: null, promo: 'SPRING' }, params))
	);
});

test('a read parameter without a declared version counts by its value', async () => {
	const named = template(slot('greeting', 'hello', { reads: ['name'] }));
	const declared = new RequestParams([{ name: 'name', read: (query) => query.get('name') }]);
	const policies = { greeting: local };
	const ann = await resolvePageData(named, access(policies), NOW, { name: 'Ann' }, declared);
	const bob = await resolvePageData(named, access(policies), NOW, { name: 'Bob' }, declared);
	const empty = await resolvePageData(named, access(policies), NOW, { name: '' }, declared);
	const none = await resolvePageData(named, access(policies), NOW, { name: null }, declared);
	assert.equal(new Set([ann, bob, empty, none].map((data) => contentVersion(URL_A, 1, data))).size, 4);
});

test('data a day old is fine for a daily source until its refresh is overdue by more than staleSeconds', async () => {
	const daily = { mortgage: { ...scheduled, refreshAt: '10:45' } };
	const dayOld = (expiresAt: number) => access(daily, { scheduled: async () => ({ data: 1, fetchedAt: NOW - 86_000_000, version: 'v', expiresAt }) });
	assert.deepEqual((await resolvePageData(template(slot('mortgage', 'purchase')), dayOld(NOW + 400_000), NOW)).withheld, []);
	assert.deepEqual((await resolvePageData(template(slot('mortgage', 'purchase')), dayOld(NOW - 899_000), NOW)).withheld, [], 'overdue, within the stale window');
	assert.equal((await resolvePageData(template(slot('mortgage', 'purchase')), dayOld(NOW - 901_000), NOW)).withheld.length, 1);
});

test('two pages fetched in the same millisecond with the same values get different content versions', async () => {
	const data = await resolvePageData(template(), access({}), NOW);
	assert.notEqual(contentVersion(URL_A, 1, data), contentVersion('https://www.example.com/b.html', 1, data));
});

test('a per-request key the API did not answer is withheld and reported', async () => {
	const data = await resolvePageData(template(slot('cardApr', 'k1'), slot('cardApr', 'k2')), access({ cardApr: perRequest }, { perRequest: async () => new Map([['k1', { apr: '17.99' }]]) }), NOW);
	assert.deepEqual(data.withheld, [{ source: 'cardApr', key: 'k2', reason: 'no data' }]);
});

test('a source whose policy or read fails withholds only its own values', async () => {
	const data = await resolvePageData(
		template(slot('mortgage', 'purchase'), slot('cdRates', '60601')),
		access({ cdRates: scheduled }, { policy: (source) => (source === 'mortgage' ? Promise.reject(null) : scheduled) }),
		NOW
	);
	assert.deepEqual(data.withheld, [{ source: 'mortgage', key: null, reason: 'policy failed: null' }]);
	assert.equal(data.values.get('cdRates')?.get('60601'), 'cdRates:60601');
});

test('freshness is judged when a slow read returns, not when the request started', async () => {
	let clock = NOW;
	const slow = access({ mortgage: scheduled }, {
		scheduled: async () => {
			clock = NOW + 60_000 + 901_000;
			return { data: 'old', fetchedAt: NOW - 1000, version: 'v1', expiresAt: NOW + 60_000 };
		},
	});
	const data = await resolvePageData(template(slot('mortgage', 'purchase')), slow, () => clock);
	assert.equal(data.withheld[0]?.reason, 'more than 900s past its refresh');
});

test("a rendered placeholder is replaced by the binder's withheld form", async () => {
	const binder: Binder = {
		id: 'mortgage',
		source: 'mortgage',
		find: () => [],
		render: (_slot, data) => (data === undefined ? '<p>Rates are on our site.</p>' : '<p>Rate: NaN%</p>'),
	};
	const page = template(slot('mortgage', 'purchase'));
	const data = await resolvePageData(page, access({ mortgage: scheduled }), NOW);
	const flagged: string[] = [];
	assert.equal(renderPage(page, data, new Map([['mortgage', binder]]), { onPlaceholder: (s) => flagged.push(s.binder) }), '<p>Rates are on our site.</p>');
	assert.deepEqual(flagged, ['mortgage']);
});

test("the app's own placeholders are caught too, and a withheld form that still has one renders nothing", async () => {
	const binder: Binder = { id: 'date', source: 'date', find: () => [], render: () => '<p>Prices as of !priceDate.</p>' };
	const page = template(slot('date', 'today'));
	const data = await resolvePageData(page, access({ date: scheduled }), NOW);
	assert.equal(renderPage(page, data, new Map([['date', binder]])), '<p>Prices as of !priceDate.</p>', 'not a placeholder unless the app says so');
	assert.equal(renderPage(page, data, new Map([['date', binder]]), { placeholders: [/!priceDate/] }), '');
});

test('placeholders are text scripts write only for missing data', () => {
	for (const html of ['<p>currently <b>$</b>.</p>', '<p>$ annual fee</p>', '<p>Earn up to <span></span> % APY</p>', '<td>undefined</td>', '<p>Invalid Date</p>', '<span aria-label="NaN% APR">x</span>']) {
		assert.ok(hasPlaceholder(html), html);
	}
	for (const html of ['<p><sup>$</sup><span>95</span> annual fee</p>', '<p>3.50 % APY</p>', '<p>Rate (%)</p>', '<p>$1,000 in 90 days</p>', '<p>$.50</p>', '<p>12/03 &lt;b&gt;$&amp;</p>']) {
		assert.ok(!hasPlaceholder(html), html);
	}
	assert.ok(hasPlaceholder('<p>as of !currentDate</p>', [/!currentDate|\$date\b/]));
	assert.ok(hasPlaceholder('<span aria-label="as of $date">x</span>', [/!currentDate|\$date\b/]), 'aria-labels are checked against app patterns too');
});

test("script and style contents aren't checked as text; the app's isUnfilled hook checks them, and a hook that throws fails closed", async () => {
	const ld = (json: string) => `<script type="application/ld+json">${json}</script>`;
	assert.equal(hasPlaceholder(ld('{"@type":"Offer","price":"NaN"}')), false);
	assert.equal(hasPlaceholder('<style>.x::after { content: "undefined" }</style>'), false);
	assert.equal(hasPlaceholder(`<p>Price: null</p>${ld('{}')}`), true, 'text outside them is checked as before');

	let json = '{"price":"24.00"}';
	const binder: Binder = { id: 'offer', source: 'offer', find: () => [], render: (_slot, data) => (data === undefined ? '<p>See the site.</p>' : ld(json)) };
	const page = template(slot('offer', 'basic'));
	const data = await resolvePageData(page, access({ offer: scheduled }), NOW);
	const binders = new Map([['offer', binder]]);
	const parses = (html: string): boolean => {
		const body = /<script[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1];
		if (body !== undefined) JSON.parse(body);
		return false;
	};
	const flagged: string[] = [];
	assert.equal(renderPage(page, data, binders, { isUnfilled: parses }), ld(json));
	json = '{"price": ';
	assert.equal(renderPage(page, data, binders, { isUnfilled: parses, onPlaceholder: (s) => flagged.push(s.binder) }), '<p>See the site.</p>');
	assert.deepEqual(flagged, ['offer']);
	json = '{"price":"24.00"}';
	assert.equal(renderPage(page, data, binders, { isUnfilled: () => true }), '', 'a withheld form the hook rejects renders nothing');
	assert.equal(
		renderPage(page, data, binders, {
			isUnfilled: () => {
				throw new Error('bug');
			},
		}),
		''
	);
});

test('a pushed source is read from its pushed rows and judged by their expiry; it makes the page pushed', async () => {
	const pushed: SourcePolicy = { ...scheduled, mode: 'pushed', ttlSeconds: 60, staleSeconds: 0 };
	const page = template(slot('notices', 'us'), slot('mortgage', 'purchase'));
	const data = await resolvePageData(page, access({ notices: pushed, mortgage: scheduled }), NOW);
	assert.equal(data.kind, 'pushed');
	assert.equal(data.values.get('notices')?.get('us'), 'notices:us');
	const old = await resolvePageData(page, access({ notices: pushed, mortgage: scheduled }), NOW + 60_000);
	assert.deepEqual(old.withheld, [{ source: 'notices', key: 'us', reason: 'more than 0s past its refresh' }]);
	const withdrawn = await resolvePageData(page, access({ notices: pushed, mortgage: scheduled }, { pushed: async () => ({ data: null, fetchedAt: NOW, version: 'x', expiresAt: NOW + 1 }) }), NOW);
	assert.deepEqual(withdrawn.withheld, [{ source: 'notices', key: 'us', reason: 'no data' }], 'a pushed null withdraws the value');
});
