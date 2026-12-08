import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SourcePolicy } from '../src/pageData.ts';
import { refreshDueDailySnapshots, repeat, startDailyRefresh } from '../src/refreshJobs.ts';
import type { ShellRuntime } from '../src/runtime.ts';

const NOW = Date.parse('2026-12-04T16:46:00Z');
const CENTRAL = 'America/Chicago';
const policies: Record<string, SourcePolicy> = {
	mortgage: { mode: 'scheduled', ttlSeconds: 0, refreshAt: '10:45', retryUnchanged: true, staleSeconds: 900, timeZone: CENTRAL },
	cdRates: { mode: 'scheduled', ttlSeconds: 3600, refreshAt: null, retryUnchanged: false, staleSeconds: 900, timeZone: CENTRAL },
	offices: { mode: 'off', ttlSeconds: 0, refreshAt: '11:00', retryUnchanged: false, staleSeconds: 900, timeZone: CENTRAL },
};
const policyOf = async (source: string) => policies[source];

test('refreshes only due rows of sources with a daily time, and spaces attempts after a failure', async () => {
	const rows = [
		{ id: 'mortgage:purchase', expiresAt: NOW - 60_000 },
		{ id: 'mortgage:refinance', expiresAt: NOW + 3_600_000 },
		{ id: 'cdRates:60601', expiresAt: NOW - 60_000 },
		{ id: 'offices:mn', expiresAt: NOW - 60_000 },
	];
	const refreshed: string[] = [];
	const lastAttempt = new Map<string, number>();
	const due = await refreshDueDailySnapshots(rows, policyOf, async (id) => refreshed.push(id), lastAttempt, 300_000, NOW);
	assert.deepEqual(due, { refreshed: ['mortgage:purchase'], failed: [] }, 'hourly rows wait for a request; off sources are left alone');
	assert.deepEqual(refreshed, ['mortgage:purchase']);

	const failing = async () => Promise.reject(new Error('origin down'));
	const none = { refreshed: [], failed: [] };
	assert.deepEqual(await refreshDueDailySnapshots(rows, policyOf, failing, lastAttempt, 300_000, NOW + 60_000), none, 'tried a minute ago');
	assert.deepEqual(await refreshDueDailySnapshots(rows, policyOf, failing, lastAttempt, 300_000, NOW + 300_000), { refreshed: [], failed: ['mortgage:purchase'] });
});

test('a row fetched before its daily time is due, even when the time was moved after it was stored', async () => {
	// 16:46Z is 10:46 Central. Stored at 08:00 Central, expiring at tomorrow's old 10:45; the time is now 09:00.
	const moved = async (source: string) => ({ ...policies[source], refreshAt: '09:00' });
	const rows = [
		{ id: 'mortgage:purchase', fetchedAt: Date.parse('2026-12-04T14:00:00Z'), expiresAt: NOW + 86_400_000 },
		{ id: 'mortgage:refinance', fetchedAt: Date.parse('2026-12-04T15:30:00Z'), expiresAt: NOW + 86_400_000 },
		{ id: 'no-colon', fetchedAt: 0, expiresAt: 0 },
	];
	const outcome = await refreshDueDailySnapshots(rows, moved, async () => {}, new Map(), 300_000, NOW);
	assert.deepEqual(outcome.refreshed, ['mortgage:purchase']);
});

test("a daily time is read in the source's time zone", async () => {
	// 16:46Z is 11:46 in New York: a row fetched at 10:30 New York is behind a 11:00 New York time, not a 11:00 Central one.
	const fetchedAt = Date.parse('2026-12-04T15:30:00Z');
	const rows = [{ id: 'offices:ny', fetchedAt, expiresAt: NOW + 86_400_000 }];
	const at = (timeZone: string) => async () => ({ ...policies.offices, mode: 'scheduled' as const, timeZone });
	assert.deepEqual((await refreshDueDailySnapshots(rows, at('America/New_York'), async () => {}, new Map(), 300_000, NOW)).refreshed, ['offices:ny']);
	assert.deepEqual((await refreshDueDailySnapshots(rows, at(CENTRAL), async () => {}, new Map(), 300_000, NOW)).refreshed, []);
});

test('repeat runs again only after a run ends, and stops', async () => {
	let runs = 0;
	let errors = 0;
	const stop = repeat(
		async () => {
			runs++;
			if (runs === 1) throw new Error('first run fails');
		},
		1,
		() => 1,
		() => errors++
	);
	// A stalled CI runner can delay the second run, so wait for it.
	for (const deadline = Date.now() + 5000; runs < 2 && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 5));
	stop();
	const stoppedAt = runs;
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.ok(stoppedAt >= 2, `ran ${stoppedAt} times`);
	assert.equal(errors, 1, 'a failed run is reported and the job keeps running');
	assert.equal(runs, stoppedAt, 'no run after stop');
});

test('with backgroundRefresh off the job refetches nothing, and turning it on takes effect without a restart', async () => {
	const settings = { refreshCheckSeconds: 0.005, backgroundRefresh: false, sourceRetrySeconds: 300, pageGroups: [], pageRefreshConcurrency: 1 };
	const refreshed: string[] = [];
	const runtime = {
		settings,
		store: {
			snapshotRows: () => [{ id: 'mortgage:purchase', expiresAt: Date.now() - 60_000 }],
			pageRows: () => [],
			refreshSnapshot: async (id: string) => refreshed.push(id),
			refetchPage: async () => {},
		},
		policies: { policyOf },
		logger: {},
	} as unknown as ShellRuntime;
	const stop = startDailyRefresh(runtime);
	try {
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(refreshed, [], 'a due row waits for a request');
		settings.backgroundRefresh = true;
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(refreshed, ['mortgage:purchase']);
	} finally {
		stop();
	}
});

test("at a page group's daily time its stored pages are refetched, a few at a time, and other pages are left alone", async () => {
	const { refreshDueDailyPages } = await import('../src/refreshJobs.ts');
	// 16:46Z is 10:46 Central, after a 10:00 group time.
	const groups = [
		{ name: 'news', pattern: /^\/news\//, refreshAt: '10:00', timeZone: CENTRAL },
		{ name: 'rates', pattern: /^\/rates\//, refreshSeconds: 3600, timeZone: CENTRAL },
	];
	const before = Date.parse('2026-12-04T15:30:00Z');
	const after = Date.parse('2026-12-04T16:10:00Z');
	const rows = [
		...['a', 'b', 'c', 'd', 'e'].map((name) => ({ url: `https://www.example.com/news/${name}.html`, status: 200, fetchedAt: before })),
		{ url: 'https://www.example.com/news/fresh.html', status: 200, fetchedAt: after },
		{ url: 'https://www.example.com/news/gone.html', status: 404, fetchedAt: before },
		{ url: 'https://www.example.com/rates/cd.html', status: 200, fetchedAt: before },
	];
	let running = 0;
	let most = 0;
	const refetch = async () => {
		most = Math.max(most, ++running);
		await new Promise((resolve) => setTimeout(resolve, 2));
		running--;
	};
	const lastAttempt = new Map<string, number>();
	const outcome = await refreshDueDailyPages(rows, groups, refetch, lastAttempt, 300_000, 2, NOW);
	assert.deepEqual(outcome.refreshed.map((url) => url.split('/').pop()), ['a.html', 'b.html', 'c.html', 'd.html', 'e.html']);
	assert.equal(most, 2, 'no more than refreshConcurrency at once');
	const again = await refreshDueDailyPages(rows, groups, refetch, lastAttempt, 300_000, 2, NOW + 60_000);
	assert.deepEqual(again, { refreshed: [], failed: [] }, 'tried a minute ago');
	const failing = await refreshDueDailyPages(rows.slice(0, 1), groups, async () => Promise.reject(new Error('down')), new Map(), 300_000, 2, NOW);
	assert.equal(failing.failed.length, 1);
	assert.deepEqual(await refreshDueDailyPages(rows, [groups[1]], refetch, new Map(), 300_000, 2, NOW), { refreshed: [], failed: [] }, 'no daily group, no scan');
});
