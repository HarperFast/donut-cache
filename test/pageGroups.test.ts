import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupOf, originMaxAgeOf, pageExpiry, type PageGroup } from '../src/pageGroups.ts';
import { settingsWith } from './support/settings.ts';

const at = (iso: string): number => Date.parse(iso);
const group = (name: string, match: string, extra: Partial<PageGroup> = {}): PageGroup => ({ name, pattern: new RegExp(match), timeZone: 'America/Chicago', ...extra });

test('the first group whose pattern matches the path and query wins', () => {
	const groups = [group('rates', '^/rates/'), group('html', '\\.html$'), group('sorted', '\\?sort=')];
	assert.equal(groupOf('https://www.example.com/rates/cd.html', groups)?.name, 'rates');
	assert.equal(groupOf('https://www.example.com/about.html', groups)?.name, 'html');
	assert.equal(groupOf('https://www.example.com/list?sort=price', groups)?.name, 'sorted');
	assert.equal(groupOf('https://www.example.com/', groups), undefined);
	assert.equal(groupOf('https://www.example.com/rates/', []), undefined);
});

test("reads the origin's max-age for a shared cache, and 0 when it may not be kept", () => {
	assert.equal(originMaxAgeOf('public, max-age=600'), 600);
	assert.equal(originMaxAgeOf('max-age=600, s-maxage=3600'), 3600, 's-maxage first');
	assert.equal(originMaxAgeOf('no-cache'), 0);
	assert.equal(originMaxAgeOf('private, max-age=600'), 0);
	assert.equal(originMaxAgeOf('no-store'), 0);
	assert.equal(originMaxAgeOf('public'), null);
	assert.equal(originMaxAgeOf('max-age=soon'), null);
	assert.equal(originMaxAgeOf(null), null);
});

test("a page's expiry follows its group: origin max-age within bounds, then the daily time, then the interval", () => {
	const fetchedAt = at('2026-12-04T15:00:00Z'); // 09:00 Central
	const groups = [
		group('rates', '^/rates/', { refreshSeconds: 3600 }),
		group('releases', '^/news/', { refreshAt: '10:00' }),
		group('origin', '^/live/', { originMaxAge: { min: 300, max: 86400 }, refreshSeconds: 1800 }),
	];
	const settings = { pageGroups: groups, pageRefreshSeconds: 86400 };
	const expiry = (path: string, cacheControl: string | null = null) => pageExpiry(`https://www.example.com${path}`, fetchedAt, cacheControl, settings);
	assert.equal(expiry('/rates/cd.html'), fetchedAt + 3_600_000);
	assert.equal(expiry('/news/today.html'), at('2026-12-04T16:00:00Z'), '10:00 Central today');
	assert.equal(expiry('/live/a.html', 'max-age=600'), fetchedAt + 600_000);
	assert.equal(expiry('/live/a.html', 'max-age=5'), fetchedAt + 300_000, 'clamped up to the min');
	assert.equal(expiry('/live/a.html', 'max-age=999999'), fetchedAt + 86_400_000, 'clamped down to the max');
	assert.equal(expiry('/live/a.html', 'no-cache'), fetchedAt + 300_000, 'may not be kept: the min');
	assert.equal(expiry('/live/a.html'), fetchedAt + 1_800_000, 'no max-age: the group interval');
	assert.equal(expiry('/other.html'), fetchedAt + 86_400_000, 'no group: pages.refreshSeconds');
});

test("an origin max-age never keeps a page past its group's daily time", () => {
	const fetchedAt = at('2026-12-04T15:00:00Z'); // 09:00 Central
	const settings = { pageGroups: [group('news', '^/news/', { refreshAt: '10:00', originMaxAge: { min: 300, max: 86400 } })], pageRefreshSeconds: 86400 };
	const expiry = (cacheControl: string) => pageExpiry('https://www.example.com/news/today.html', fetchedAt, cacheControl, settings);
	assert.equal(expiry('max-age=43200'), at('2026-12-04T16:00:00Z'), 'due at 10:00 Central, not 21:00');
	assert.equal(expiry('max-age=600'), fetchedAt + 600_000, 'a shorter max-age still wins');
});

test('page groups are read from config and checked at startup', () => {
	const settings = settingsWith({
		timeZone: 'America/New_York',
		pages: {
			groups: [
				{ name: 'rates', match: '^/rates/', refreshAt: '10:00', timeZone: 'America/Chicago' },
				{ name: 'live', match: '^/live/', originMaxAge: { min: 60, max: 3600 } },
			],
			refreshConcurrency: 2,
		},
	});
	assert.deepEqual(
		settings.pageGroups.map(({ name, refreshAt, timeZone, originMaxAge }) => ({ name, refreshAt, timeZone, originMaxAge })),
		[
			{ name: 'rates', refreshAt: '10:00', timeZone: 'America/Chicago', originMaxAge: undefined },
			{ name: 'live', refreshAt: undefined, timeZone: 'America/New_York', originMaxAge: { min: 60, max: 3600 } },
		]
	);
	assert.equal(settings.pageRefreshConcurrency, 2);
	assert.equal(settingsWith().pageRefreshConcurrency, 4);
	const bad = (groups: unknown) => () => settingsWith({ pages: { groups } });
	assert.throws(bad('x'), /pages.groups must be a list/);
	assert.throws(bad([{ match: '^/' }]), /pages.groups\[0\].name/);
	assert.throws(bad([{ name: 'a', match: '^/' }, { name: 'a', match: '^/b' }]), /is used twice/);
	assert.throws(bad([{ name: 'a', match: '(' }]), /match is not a regular expression/);
	assert.throws(bad([{ name: 'a', match: '^/', refreshSeconds: 60, refreshAt: '10:00' }]), /refreshSeconds or refreshAt, not both/);
	assert.throws(bad([{ name: 'a', match: '^/', refreshAt: '10am' }]), /refreshAt must be HH:MM/);
	assert.throws(bad([{ name: 'a', match: '^/', refreshSeconds: 0 }]), /refreshSeconds must be at least 1/);
	assert.throws(bad([{ name: 'a', match: '^/', originMaxAge: { min: 600, max: 60 } }]), /max must be at least its min/);
	assert.throws(bad([{ name: 'a', match: '^/', timeZone: 'Central' }]), /timeZone must be an IANA time zone/);
});
