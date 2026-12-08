import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RequestParams } from '../src/params.ts';
import { originUrlOf, RequestRejectedError, resolveRequest } from '../src/request.ts';
import { settingsWith } from './support/settings.ts';

const settings = settingsWith({ queryAllowlist: ['term', 'a'] });

const request = (url: string, headers: Record<string, string> = {}, method = 'GET') => {
	const all = new Headers({ 'x-harper-token': 'edge-secret', 'x-forwarded-host': 'www.example.com', ...headers });
	return { method, url, headers: all };
};

const statusOf = (fn: () => unknown): number => {
	try {
		fn();
	} catch (error) {
		assert.ok(error instanceof RequestRejectedError);
		return error.statusCode;
	}
	throw new Error('expected a RequestRejectedError');
};

test('builds the origin URL from the forwarded host and path', () => {
	const target = resolveRequest(request('/home-loans/mortgage-rates.html'), settings);
	assert.equal(target.originUrl, 'https://www.example.com/home-loans/mortgage-rates.html');
	assert.deepEqual(target.client, { name: 'unknown', category: 'other' });
});

test('keeps a trailing slash', () => {
	assert.equal(resolveRequest(request('/offices/ca/san-francisco/'), settings).originUrl, 'https://www.example.com/offices/ca/san-francisco/');
});

test('drops query parameters outside the allowlist and sorts the rest', () => {
	assert.equal(resolveRequest(request('/cds.html?utm_source=chatgpt.com&term=12&a=1'), settings).originUrl, 'https://www.example.com/cds.html?a=1&term=12');
	assert.equal(resolveRequest(request('/cds.html?utm_source=chatgpt.com'), settings).originUrl, 'https://www.example.com/cds.html');
});

test('a path cannot change the origin host', () => {
	assert.equal(resolveRequest(request('//evil.example/x'), settings).originUrl, 'https://www.example.com//evil.example/x');
	assert.equal(resolveRequest(request('/../../x'), settings).originUrl, 'https://www.example.com/x');
});

test('classifies the client for metrics', () => {
	assert.deepEqual(resolveRequest(request('/x.html', { 'x-harper-client': 'GPTBot' }), settings).client, { name: 'GPTBot', category: 'training' });
	const classify = () => ({ name: 'edge-name', category: 'edge-category' });
	assert.deepEqual(resolveRequest(request('/x.html'), settings, { classify }).client, { name: 'edge-name', category: 'edge-category' });
});

test('rejects requests that are not from the edge or not for an allowed host', () => {
	assert.equal(statusOf(() => resolveRequest(request('/x.html', { 'x-harper-token': 'wrong' }), settings)), 403);
	assert.equal(statusOf(() => resolveRequest({ method: 'GET', url: '/x.html', headers: new Headers({ 'x-forwarded-host': 'www.example.com' }) }, settings)), 403);
	assert.equal(statusOf(() => resolveRequest(request('/x.html', { 'x-forwarded-host': 'evil.example' }), settings)), 403);
	assert.equal(statusOf(() => resolveRequest({ method: 'GET', url: '/x.html', headers: new Headers({ 'x-harper-token': 'edge-secret' }) }, settings)), 400);
});

test('rejects writes and requests that already passed through Harper', () => {
	assert.equal(statusOf(() => resolveRequest(request('/x.html', {}, 'POST'), settings)), 405);
	assert.equal(statusOf(() => resolveRequest(request('/x.html', { 'x-harper-origin-fetch': 'harper-identity' }), settings)), 508);
});

test('the loop and token checks come before the method check', () => {
	assert.equal(statusOf(() => resolveRequest(request('/x.html', { 'x-harper-token': 'wrong' }, 'POST'), settings)), 403);
	assert.equal(statusOf(() => resolveRequest(request('/x.html', { 'x-harper-origin-fetch': 'x' }, 'POST'), settings)), 508);
});

test('header names come from settings', () => {
	const custom = settingsWith({ edge: { tokenHeader: 'X-Edge-Auth', forwardedHostHeader: 'x-original-host' }, clients: { nameHeader: 'x-bot' } });
	const target = resolveRequest(
		{ method: 'GET', url: '/x.html', headers: new Headers({ 'x-edge-auth': 'edge-secret', 'x-original-host': 'www.example.com', 'x-bot': 'ClaudeBot' }) },
		custom
	);
	assert.equal(target.originUrl, 'https://www.example.com/x.html');
	assert.equal(target.client.name, 'ClaudeBot');
});

test('a header Harper returns as a list counts by its first value', () => {
	const headers = { get: (name: string) => ({ 'x-harper-token': ['edge-secret', 'other'], 'x-forwarded-host': 'www.example.com' })[name] ?? null };
	assert.equal(resolveRequest({ method: 'GET', url: '/x.html', headers }, settings).originUrl, 'https://www.example.com/x.html');
});

test('reads the declared request parameters, and keeps them out of the origin URL', () => {
	const params = new RequestParams([
		{ name: 'zipcode', read: (query) => (/^\d{5}$/.test(query.get('zipcode') ?? '') ? query.get('zipcode') : null) },
		{ name: 'promo', read: (query) => [...query].find(([name]) => /^(offer|promo)/i.test(name))?.[1] ?? null },
	]);
	const target = resolveRequest(request('/cds.html?utm_source=x&zipcode=90210&promoCode=SPECIALS&offerId=Z'), settings, { params });
	assert.equal(target.originUrl, 'https://www.example.com/cds.html');
	assert.deepEqual(target.request, { zipcode: '90210', promo: 'SPECIALS' });
	assert.deepEqual(resolveRequest(request('/cds.html?zipcode=9021'), settings, { params }).request, { zipcode: null, promo: null });
	assert.deepEqual(resolveRequest(request('/cds.html'), settings).request, {}, 'an app that declares none reads none');
});

test('only https URLs on an allowed host are origin URLs, keyed as a bot request would be', () => {
	assert.equal(originUrlOf('https://www.example.com/x.html?b=1&term=12&a=2', settings), 'https://www.example.com/x.html?a=2&term=12');
	for (const url of ['https://evil.example/', 'http://www.example.com/x.html', 'https://user@www.example.com/', 'https://www.example.com:8443/', 'not a url']) {
		assert.equal(originUrlOf(url, settings), null, url);
	}
	assert.equal(originUrlOf('https://www.example.com:443/x.html', settings), 'https://www.example.com/x.html', 'the default port is the bare host');
});

test('a host listed with a port matches only that port, for a bot request and an origin URL', () => {
	const local = settingsWith({ originHosts: ['localhost:8443'] });
	assert.equal(originUrlOf('https://localhost:8443/plans.html', local), 'https://localhost:8443/plans.html');
	assert.equal(originUrlOf('https://localhost/plans.html', local), null);
	assert.equal(resolveRequest(request('/plans.html', { 'x-forwarded-host': 'localhost:8443' }), local).originUrl, 'https://localhost:8443/plans.html');
	assert.equal(statusOf(() => resolveRequest(request('/plans.html', { 'x-forwarded-host': 'localhost:9999' }), local)), 403);
});
