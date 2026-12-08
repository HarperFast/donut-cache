import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { CompressedBodyCache } from '../src/compress.ts';
import { buildPageResponse, passThroughResponse, type PageResponseInput } from '../src/response.ts';

const input = (overrides: Partial<PageResponseInput> = {}): PageResponseInput => ({
	method: 'GET',
	acceptEncoding: null,
	cacheControl: 'no-store',
	contentVersion: 'v1',
	render: () => '<p>rates</p>',
	compressedBodies: new CompressedBodyCache(10),
	...overrides,
});

test('a 200 carries the body, Cache-Control and Vary, and no validators', () => {
	const response = buildPageResponse(input());
	assert.equal(response.status, 200);
	assert.equal(response.body, '<p>rates</p>');
	assert.equal(response.headers.get('cache-control'), 'no-store');
	assert.equal(response.headers.get('vary'), 'Accept-Encoding');
	assert.equal(response.headers.get('etag'), null);
	assert.equal(response.headers.get('last-modified'), null);
});

test('compresses once per content version; HEAD carries the encoding without rendering', () => {
	let renders = 0;
	const cache = new CompressedBodyCache(10);
	const render = () => (renders++, '<p>rates</p>');
	const first = buildPageResponse(input({ acceptEncoding: 'gzip', render, compressedBodies: cache }));
	assert.equal(first.headers.get('content-encoding'), 'gzip');
	assert.equal(gunzipSync(first.body as Buffer).toString(), '<p>rates</p>');
	buildPageResponse(input({ acceptEncoding: 'gzip', render, compressedBodies: cache }));
	assert.equal(renders, 1);
	const head = buildPageResponse(input({ method: 'HEAD', acceptEncoding: 'br', render, compressedBodies: cache }));
	assert.equal(head.headers.get('content-encoding'), 'br');
	assert.equal(head.body, undefined);
	assert.equal(renders, 1);
	buildPageResponse(input({ acceptEncoding: 'gzip', contentVersion: 'v2', render, compressedBodies: cache }));
	assert.equal(renders, 2, 'new content is rendered again');
});

test('origin redirects and errors pass through', () => {
	const redirect = passThroughResponse({ status: 301, location: 'https://www.example.com/new.html' }, 'no-store');
	assert.equal(redirect.status, 301);
	assert.equal(redirect.headers.get('location'), 'https://www.example.com/new.html');
	assert.equal(passThroughResponse({ status: 404, location: null }, 'no-store').status, 404);
});

test('a 204 or 304 from the origin carries no body', () => {
	assert.equal(passThroughResponse({ status: 304, location: null }, 'no-store').body, undefined);
	assert.equal(passThroughResponse({ status: 404, location: null }, 'no-store').status, 404);
});

test('with validators, the ETag is the content version and a matching If-None-Match gets a 304', () => {
	let renders = 0;
	const render = () => (renders++, '<p>rates</p>');
	const on = (overrides: Partial<PageResponseInput>) => buildPageResponse(input({ validators: true, render, ...overrides }));
	const full = on({});
	assert.equal(full.status, 200);
	assert.equal(full.headers.get('etag'), 'W/"v1"');
	for (const ifNoneMatch of ['W/"v1"', '"v1"', 'W/"v0", W/"v1"', '*']) {
		const notModified = on({ ifNoneMatch, acceptEncoding: 'br' });
		assert.equal(notModified.status, 304, ifNoneMatch);
		assert.equal(notModified.body, undefined);
		assert.equal(notModified.headers.get('etag'), 'W/"v1"');
		assert.equal(notModified.headers.get('cache-control'), 'no-store');
	}
	assert.equal(on({ ifNoneMatch: 'W/"v0"' }).status, 200, 'another version gets the page');
	assert.equal(renders, 2, 'a 304 renders nothing');
	assert.equal(buildPageResponse(input({ ifNoneMatch: 'W/"v1"' })).status, 200, 'without validators a conditional request gets the full page');
});
