import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SourceDefinition } from '../src/app.ts';
import { applyOverride, basePolicy, checkBasePolicies, PolicyResolver, type PolicyOverride } from '../src/policy.ts';
import { settingsWith } from './support/settings.ts';

const source = (id: string, defaultPolicy: SourceDefinition['defaultPolicy']): SourceDefinition => ({ id, defaultPolicy, fetch: async () => new Map() });

const hourly = source('deposit', { mode: 'scheduled', ttlSeconds: 3600 });
const daily = source('mortgage', { mode: 'scheduled', refreshAt: '10:45', retryUnchanged: true });

test("a source's default fills the plugin's defaults, and config's policy goes on top", () => {
	const settings = settingsWith({ timeZone: 'America/Chicago', sources: { staleSeconds: 600, policies: { mortgage: { refreshAt: '11:00' } } } });
	assert.deepEqual(basePolicy('deposit', hourly, settings), {
		mode: 'scheduled',
		ttlSeconds: 3600,
		refreshAt: null,
		retryUnchanged: false,
		staleSeconds: 600,
		timeZone: 'America/Chicago',
	});
	assert.equal(basePolicy('mortgage', daily, settings).refreshAt, '11:00');
	assert.equal(basePolicy('mortgage', daily, settings).retryUnchanged, true);
	assert.equal(basePolicy('unknown', undefined, settings).mode, 'off', 'a source the app does not define is off');
});

test('a SourcePolicy row overrides the fields it sets; a malformed field keeps the base', () => {
	const base = basePolicy('mortgage', daily, settingsWith());
	const warnings: string[] = [];
	const warn = (message: string) => warnings.push(message);
	assert.deepEqual(applyOverride('mortgage', base, { staleSeconds: 60 }, warn), { ...base, staleSeconds: 60 });
	assert.equal(applyOverride('mortgage', base, { refreshAt: null, ttlSeconds: 600 }, warn).refreshAt, null, 'null clears the daily time');
	assert.equal(applyOverride('mortgage', base, { refreshAt: '9am' }, warn).refreshAt, '10:45');
	assert.equal(applyOverride('mortgage', base, { mode: 'sometimes' }, warn), base);
	assert.equal(applyOverride('mortgage', base, { ttlSeconds: -1, staleSeconds: 1.5 }, warn).staleSeconds, base.staleSeconds);
	assert.equal(applyOverride('mortgage', base, undefined, warn), base);
	assert.deepEqual(warnings, ["Ignoring SourcePolicy mortgage refreshAt '9am': not HH:MM", "Ignoring SourcePolicy mortgage: unknown mode 'sometimes'"]);
});

test('an override that would refetch on every request is ignored', () => {
	const perRequest = basePolicy('cards', source('cards', { mode: 'perRequest' }), settingsWith());
	const warnings: string[] = [];
	assert.equal(applyOverride('cards', perRequest, { mode: 'scheduled' }, (message) => warnings.push(message)), perRequest);
	assert.match(warnings[0], /scheduled needs ttlSeconds or refreshAt/);
	assert.equal(applyOverride('cards', perRequest, { mode: 'scheduled', ttlSeconds: 21600 }, () => {}).mode, 'scheduled');
});

test('a pushed source needs ttlSeconds, and only a source with a fetch may be scheduled or per-request', () => {
	const notices: SourceDefinition = { id: 'notices', defaultPolicy: { mode: 'pushed' } };
	assert.throws(() => checkBasePolicies([notices], settingsWith()), /source 'notices': pushed needs ttlSeconds/);
	assert.doesNotThrow(() => checkBasePolicies([notices], settingsWith({ sources: { policies: { notices: { ttlSeconds: 600 } } } })));
	assert.throws(
		() => checkBasePolicies([notices], settingsWith({ sources: { policies: { notices: { mode: 'scheduled', ttlSeconds: 600 } } } })),
		/scheduled needs a fetch, and the source has none/
	);
	const base = basePolicy('notices', { ...notices, defaultPolicy: { mode: 'pushed', ttlSeconds: 600 } }, settingsWith());
	const warnings: string[] = [];
	const warn = (message: string) => warnings.push(message);
	assert.equal(applyOverride('notices', base, { mode: 'perRequest' }, warn, false), base);
	assert.equal(applyOverride('notices', base, { ttlSeconds: 0 }, warn, false), base);
	assert.equal(applyOverride('notices', base, { mode: 'off' }, warn, false).mode, 'off');
	assert.deepEqual(warnings, [
		'Ignoring SourcePolicy notices: perRequest needs a fetch, and the source has none',
		'Ignoring SourcePolicy notices: pushed needs ttlSeconds, how long a value pushed without validUntil stays good',
	]);
});

test('a scheduled default with neither interval nor time refuses to start', () => {
	assert.throws(() => checkBasePolicies([source('x', { mode: 'scheduled' })], settingsWith()), /source 'x': scheduled needs ttlSeconds or refreshAt/);
	assert.doesNotThrow(() => checkBasePolicies([source('x', { mode: 'scheduled' })], settingsWith({ sources: { policies: { x: { ttlSeconds: 60 } } } })));
	assert.doesNotThrow(() => checkBasePolicies([hourly, daily, source('p', { mode: 'perRequest' })], settingsWith()));
});

test('the resolver reads the row each time and remembers the last policy for the synchronous stale check', async () => {
	const rows = new Map<string, PolicyOverride>();
	const resolver = new PolicyResolver({
		sources: new Map([[daily.id, daily]]),
		settings: () => settingsWith(),
		override: async (id) => rows.get(id),
		warn: () => {},
	});
	assert.equal(resolver.lastStaleSeconds('mortgage'), 900, 'before any read: the base');
	rows.set('mortgage', { staleSeconds: 30 });
	assert.equal((await resolver.policyOf('mortgage')).staleSeconds, 30);
	assert.equal(resolver.lastStaleSeconds('mortgage'), 30);
	rows.delete('mortgage');
	assert.equal((await resolver.policyOf('mortgage')).staleSeconds, 900);
});
