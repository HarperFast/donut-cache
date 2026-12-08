import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchOrigin } from '../src/origin.ts';

const config = {
	originIdentityHeader: 'x-harper-origin-fetch',
	originIdentityValue: 'harper-identity',
	originUserAgent: 'HarperBotCache/test',
	originTimeoutMs: 1000,
	originRetries: 2,
};

test('sends Harper identity and user agent, never following redirects', async () => {
	let seen: RequestInit | undefined;
	const fakeFetch = (async (_url: string, init: RequestInit) => {
		seen = init;
		return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
	}) as typeof fetch;
	const result = await fetchOrigin('https://www.example.com/x.html', config, fakeFetch);
	const headers = new Headers(seen?.headers);
	assert.equal(headers.get('x-harper-origin-fetch'), 'harper-identity');
	assert.equal(headers.get('user-agent'), 'HarperBotCache/test');
	assert.equal(seen?.redirect, 'manual');
	assert.equal(result.status, 200);
	assert.equal(result.body, '<html></html>');
});

test('retries network failures, then gives up with the cause', async () => {
	let calls = 0;
	const failing = (async () => {
		calls++;
		throw new TypeError('fetch failed');
	}) as typeof fetch;
	await assert.rejects(fetchOrigin('https://www.example.com/x.html', config, failing), (error: Error) => {
		assert.match(error.message, /after 3 attempt/);
		assert.equal((error as Error & { statusCode: number }).statusCode, 502, 'lets Harper serve the last good value');
		assert.ok(error.cause instanceof TypeError);
		return true;
	});
	assert.equal(calls, 3);
});

test('does not retry errors that are not network failures', async () => {
	let calls = 0;
	const broken = (async () => {
		calls++;
		throw new RangeError('bad');
	}) as typeof fetch;
	await assert.rejects(fetchOrigin('https://www.example.com/x.html', config, broken));
	assert.equal(calls, 1);
});

test('retries 502, 503 and 504 answers, and reads no body but a 200\'s', async () => {
	let calls = 0;
	const flaky = (async () => {
		calls++;
		return calls < 3 ? new Response('busy', { status: 503 }) : new Response('ok', { status: 200, headers: { 'content-type': 'text/html' } });
	}) as typeof fetch;
	const result = await fetchOrigin('https://www.example.com/x.html', config, flaky);
	assert.equal(calls, 3);
	assert.equal(result.body, 'ok');
	const missing = await fetchOrigin('https://www.example.com/x.html', config, (async () => new Response('not here', { status: 404 })) as typeof fetch);
	assert.equal(missing.status, 404);
	assert.equal(missing.body, '');
});

test('every attempt of one fetch fits inside Harper\'s 10-second fill lock', async () => {
	const slow = { ...config, originTimeoutMs: 5000, originRetries: 5 };
	const timeouts: number[] = [];
	const hanging = (async (_url: string, init: RequestInit) => {
		const started = performance.now();
		return new Promise<Response>((_resolve, reject) =>
			init.signal?.addEventListener('abort', () => {
				timeouts.push(performance.now() - started);
				reject(init.signal?.reason);
			})
		);
	}) as typeof fetch;
	const started = performance.now();
	await assert.rejects(fetchOrigin('https://www.example.com/x.html', slow, hanging));
	assert.ok(performance.now() - started < 9500, `took ${performance.now() - started}ms`);
	assert.equal(timeouts.length, 2, 'a 5s attempt, then one in what is left');
});

test('a body over the size cap is refused', async () => {
	const huge = (async () => new Response('x', { status: 200, headers: { 'content-length': String(64 * 1024 * 1024) } })) as typeof fetch;
	await assert.rejects(fetchOrigin('https://www.example.com/x.html', config, huge), /over \d+ bytes/);
});
