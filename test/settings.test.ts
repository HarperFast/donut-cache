import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveSettings } from '../src/settings.ts';
import { BASE_OPTIONS, ENV, settingsWith } from './support/settings.ts';

test('defaults: daily page refetch, hourly not-found check, five-minute retries, fifteen-minute stale limit', () => {
	const settings = settingsWith();
	assert.deepEqual(
		[settings.path, settings.pageRefreshSeconds, settings.notFoundRefreshSeconds, settings.sourceRetrySeconds, settings.sourceRetryWindowSeconds, settings.sourceStaleSeconds],
		['/bot', 86400, 3600, 300, 7200, 900]
	);
	assert.deepEqual([settings.edgeTokenHeader, settings.clientNameHeader, settings.forwardedHostHeader, settings.originIdentityHeader], ['x-harper-token', 'x-harper-client', 'x-forwarded-host', 'x-harper-origin-fetch']);
	assert.equal(settings.validators, false);
	assert.equal(settings.clientCategories.length, 3, 'the AI-agent rules');
	assert.deepEqual([settings.originTimeoutMs, settings.originRetries, settings.liveFetchTimeoutMs, settings.timeZone, settings.responseCacheControl], [5000, 2, 2000, 'UTC', 'no-store']);
});

test('the background refresh job is on unless sources.backgroundRefresh is false', () => {
	assert.equal(settingsWith().backgroundRefresh, true);
	assert.equal(settingsWith({ sources: { backgroundRefresh: false } }).backgroundRefresh, false);
	assert.throws(() => settingsWith({ sources: { backgroundRefresh: 'no' } }), /sources.backgroundRefresh must be true or false/);
});

test('reads nested options, numbers given as strings included', () => {
	const settings = settingsWith({
		timeZone: 'America/Chicago',
		cacheControl: 'max-age=60',
		pages: { refreshSeconds: '3600' },
		origin: { timeoutMs: 1500, retries: 0, userAgent: 'Test/1' },
		sources: { staleSeconds: 60, policies: { mortgage: { refreshAt: '10:45', retryUnchanged: true }, offers: { mode: 'scheduled', ttlSeconds: 3600 } } },
		appOptions: { apiOrigin: 'https://www.example.com' },
	});
	assert.equal(settings.pageRefreshSeconds, 3600);
	assert.equal(settings.originTimeoutMs, 1500);
	assert.equal(settings.timeZone, 'America/Chicago');
	assert.deepEqual(settings.sourcePolicies.get('mortgage'), { refreshAt: '10:45', retryUnchanged: true });
	assert.deepEqual(settings.sourcePolicies.get('offers'), { mode: 'scheduled', ttlSeconds: 3600 });
	assert.deepEqual(settings.appOptions, { apiOrigin: 'https://www.example.com' });
});

test('secrets come from the environment variables the options name, never from config', () => {
	assert.throws(() => resolveSettings(BASE_OPTIONS, { ORIGIN_IDENTITY_VALUE: 'x' }), /EDGE_TOKEN must be set/);
	assert.throws(() => resolveSettings(BASE_OPTIONS, { EDGE_TOKEN: 'x' }), /ORIGIN_IDENTITY_VALUE must be set/);
	const named = resolveSettings({ ...BASE_OPTIONS, edge: { tokenEnv: 'CDN_TOKEN' } }, { CDN_TOKEN: 'a', ORIGIN_IDENTITY_VALUE: 'b' });
	assert.equal(named.edgeToken, 'a');
	assert.throws(() => settingsWith({ edge: { token: 'in-the-file' } }), /secrets go in the environment/);
	assert.throws(() => settingsWith({ origin: { identityValue: 'in-the-file' } }), /secrets go in the environment/);
	assert.throws(() => settingsWith({}, { ...ENV, EDGE_TOKEN: 'a\nb' }), /EDGE_TOKEN is not a valid HTTP header value/);
});

test('refuses settings that would fail later, in a request or a schedule', () => {
	assert.throws(() => settingsWith({ originHosts: [] }), /originHosts must list at least one host/);
	assert.throws(() => settingsWith({ originHosts: ['https://www.example.com'] }), /not a host name/);
	assert.throws(() => settingsWith({ appModule: '' }), /appModule must name/);
	assert.throws(() => settingsWith({ appModule: '../elsewhere.ts' }), /inside the application/);
	assert.throws(() => settingsWith({ path: 'bot' }), /path must be where the edge sends requests/);
	assert.throws(() => settingsWith({ path: undefined }), /path must be where the edge sends requests/);
	assert.throws(() => settingsWith({ validators: 'yes' }), /validators must be true or false/);
	assert.throws(() => settingsWith({ timeZone: 'Central' }), /timeZone must be an IANA time zone/);
	assert.throws(() => settingsWith({ origin: { identityHeader: 'bad header' } }), /origin.identityHeader must be an HTTP header name/);
	assert.throws(() => settingsWith({ origin: { timeoutMs: 0 } }), /origin.timeoutMs must be at least 1/);
	assert.throws(() => settingsWith({ origin: { retries: -1 } }), /origin.retries must be a non-negative integer/);
	assert.throws(() => settingsWith({ pages: { refreshSeconds: 0 } }), /pages.refreshSeconds must be at least 1/);
	assert.throws(() => settingsWith({ sources: { policies: { mortgage: { refreshAt: '10:45am' } } } }), /sources.policies.mortgage.refreshAt must be HH:MM/);
	assert.throws(() => settingsWith({ sources: { policies: { mortgage: { refreshAt: '24:00' } } } }), /must be HH:MM/);
	assert.throws(() => settingsWith({ sources: { policies: { mortgage: { mode: 'sometimes' } } } }), /mode must be one of/);
	assert.throws(() => settingsWith({ sources: { policies: { mortgage: { refreshEvery: 5 } } } }), /is not a source policy field/);
	assert.throws(() => settingsWith({ appOptions: 'x' }), /appOptions must be a mapping/);
});

test('hosts are compared lowercase, with a default port dropped', () => {
	const settings = settingsWith({ originHosts: ['WWW.Example.com', 'localhost:8443', 'other.example:443'], sourceHosts: 'api.example.com, content.example.com' });
	assert.deepEqual([...settings.originHosts], ['www.example.com', 'localhost:8443', 'other.example']);
	assert.deepEqual([...settings.sourceHosts], ['api.example.com', 'content.example.com']);
});
