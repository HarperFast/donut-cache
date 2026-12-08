import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SourceDefinition } from '../src/app.ts';
import { push, PushError, type PushRequest } from '../src/push.ts';
import { createShellState } from '../src/state.ts';
import { testRuntime } from './support/runtime.ts';

const NOW = Date.parse('2026-12-04T15:00:00Z');
const notices: SourceDefinition = { id: 'notices', defaultPolicy: { mode: 'pushed', ttlSeconds: 600, staleSeconds: 0 } };
const prices: SourceDefinition = { id: 'prices', defaultPolicy: { mode: 'scheduled', ttlSeconds: 60 }, fetch: async () => new Map() };

test('a push stores each record with its version and times; an older observation never replaces a newer one', async () => {
	const { runtime, store } = testRuntime({ sources: [notices] });
	const records = [
		{ key: 'us', data: { text: 'Closed Friday' } },
		{ key: 'ca', data: 'x', observedAt: '2026-12-04T14:00:00Z', validUntil: NOW + 60_000 },
	];
	assert.deepEqual(await push(runtime, { source: 'notices', records }, NOW), { stored: ['us', 'ca'], skipped: [] });
	const { version, ...us } = store.pushed.get('notices:us')!;
	assert.match(version, /^\S+$/);
	assert.deepEqual(us, { id: 'notices:us', source: 'notices', key: 'us', data: { text: 'Closed Friday' }, observedAt: NOW, validUntil: null });
	assert.equal(store.pushed.get('notices:ca')?.observedAt, NOW - 3_600_000);
	assert.equal(store.pushed.get('notices:ca')?.validUntil, NOW + 60_000);

	const older = await push(runtime, { source: 'notices', records: [{ key: 'us', data: 'old', observedAt: NOW - 1 }] }, NOW);
	assert.deepEqual(older, { stored: [], skipped: [{ key: 'us', reason: 'a newer observation is stored' }] });
	assert.deepEqual(store.pushed.get('notices:us')?.data, { text: 'Closed Friday' });
	await push(runtime, { source: 'notices', records: [{ key: 'us', data: 'retried', observedAt: NOW }] }, NOW);
	assert.equal(store.pushed.get('notices:us')?.data, 'retried', 'the same observation time replaces, so a feed may retry');
});

test('a pushed value is served until validUntil, else observedAt plus ttlSeconds; null withdraws it', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: NOW });
	const { runtime } = testRuntime({ sources: [notices] });
	const state = createShellState(runtime);
	await state.push('notices', [
		{ key: 'us', data: 'a' },
		{ key: 'ca', data: 'b', validUntil: NOW + 60_000 },
	]);
	const first = await state.values('notices', ['us', 'ca', 'us']);
	assert.deepEqual([...first.values], [['ca', 'b'], ['us', 'a']]);
	t.mock.timers.tick(60_001);
	const later = await state.values('notices', ['ca', 'us']);
	assert.deepEqual([...later.values.keys()], ['us']);
	assert.deepEqual(later.withheld, [{ source: 'notices', key: 'ca', reason: 'more than 0s past its refresh' }]);
	t.mock.timers.tick(540_000);
	assert.equal((await state.values('notices', ['us'])).values.size, 0, 'past observedAt + ttlSeconds');

	await state.push('notices', [{ key: 'us', data: 'c' }]);
	const before = await state.values('notices', ['us']);
	assert.equal(before.values.get('us'), 'c');
	await state.push('notices', [{ key: 'us', data: 'd' }]);
	assert.notDeepEqual((await state.values('notices', ['us'])).versions, before.versions, 'a new value is a new version');
	await state.push('notices', [{ key: 'us', data: null }]);
	assert.deepEqual((await state.values('notices', ['us'])).withheld, [{ source: 'notices', key: 'us', reason: 'no data' }]);
});

test('a malformed push stores nothing and says why', async () => {
	const { runtime, store } = testRuntime({ sources: [notices, prices] });
	const refused = (request: PushRequest, pattern: RegExp, statusCode: number) =>
		assert.rejects(push(runtime, request, NOW), (error: PushError) => pattern.test(error.message) && error.statusCode === statusCode, String(pattern));
	const record = { key: 'a', data: 1 };
	await refused({ records: [record] }, /^Send \{ "source"/, 400);
	await refused({ source: 'nope', records: [record] }, /Unknown source nope/, 404);
	await refused({ source: 'prices', records: [record] }, /prices is scheduled; only a pushed source takes pushes/, 409);
	await refused({ source: 'notices', records: [] }, /^Send/, 400);
	await refused({ source: 'notices', records: 'a' }, /^Send/, 400);
	await refused({ source: 'notices', records: Array(1001).fill(record) }, /at most 1000 records/, 413);
	await refused({ source: 'notices', records: [record, { key: '', data: 1 }] }, /records\[1\]\.key must be/, 400);
	await refused({ source: 'notices', records: [{ key: 'a\n', data: 1 }] }, /records\[0\]\.key must be/, 400);
	await refused({ source: 'notices', records: [{ key: 'a' }] }, /data is missing; null withdraws a value/, 400);
	await refused({ source: 'notices', records: [{ key: 'a', data: 1n }] }, /data is not JSON/, 400);
	await refused({ source: 'notices', records: [{ key: 'a', data: () => 1 }] }, /data is not JSON/, 400);
	await refused({ source: 'notices', records: [{ key: 'a', data: 'x'.repeat(1 << 20) }] }, /over 1048576 bytes/, 413);
	await refused({ source: 'notices', records: [{ ...record, observedAt: 'yesterday' }] }, /observedAt must be epoch milliseconds or an ISO time/, 400);
	await refused({ source: 'notices', records: [{ ...record, observedAt: NOW + 600_000 }] }, /observedAt is in the future/, 400);
	await refused({ source: 'notices', records: [{ ...record, validUntil: NOW - 1 }] }, /validUntil must be after observedAt/, 400);
	assert.equal(store.pushed.size, 0);

	store.overrides.set('notices', { mode: 'off' });
	assert.deepEqual((await push(runtime, { source: 'notices', records: [record] }, NOW)).stored, ['a'], 'an off source keeps taking pushes');
});
