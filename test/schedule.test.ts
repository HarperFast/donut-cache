import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expiryOf, isServableEntry, isTimeZone, lastDailyTime, localDate, nextDailyTime, servesStale } from '../src/schedule.ts';

const at = (iso: string): number => Date.parse(iso);
const MINUTE = 60_000;
const CENTRAL = 'America/Chicago';
const retry = { retrySeconds: 300, retryWindowSeconds: 7200 };
const daily = { ttlSeconds: 0, refreshAt: '10:45', retryUnchanged: true, timeZone: CENTRAL };

test('finds the next and last 10:45 a.m. Central in standard and daylight time', () => {
	assert.equal(nextDailyTime(at('2026-12-03T16:00:00Z'), '10:45', CENTRAL), at('2026-12-03T16:45:00Z'), '10:00 CST: later today');
	assert.equal(nextDailyTime(at('2026-12-03T17:00:00Z'), '10:45', CENTRAL), at('2026-12-04T16:45:00Z'), '11:00 CST: tomorrow');
	assert.equal(nextDailyTime(at('2026-12-03T16:45:00Z'), '10:45', CENTRAL), at('2026-12-04T16:45:00Z'), 'exactly 10:45: the next one');
	assert.equal(nextDailyTime(at('2026-07-15T15:00:00Z'), '10:45', CENTRAL), at('2026-07-15T15:45:00Z'), '10:00 CDT');
	assert.equal(lastDailyTime(at('2026-12-03T16:00:00Z'), '10:45', CENTRAL), at('2026-12-02T16:45:00Z'));
	assert.equal(lastDailyTime(at('2026-12-03T16:45:00Z'), '10:45', CENTRAL), at('2026-12-03T16:45:00Z'));
});

test('crosses the end of daylight time on 2026-11-01', () => {
	assert.equal(nextDailyTime(at('2026-10-31T17:00:00Z'), '10:45', CENTRAL), at('2026-11-01T16:45:00Z'), 'noon CDT Oct 31 to 10:45 CST Nov 1');
	assert.equal(nextDailyTime(at('2026-10-31T17:00:00Z'), '00:00', CENTRAL), at('2026-11-01T05:00:00Z'), 'midnight on the changeover day is still CDT');
});

test('daily times follow the zone they are given', () => {
	assert.equal(nextDailyTime(at('2026-12-03T08:00:00Z'), '09:00', 'UTC'), at('2026-12-03T09:00:00Z'));
	assert.equal(nextDailyTime(at('2026-12-03T08:00:00Z'), '09:00', 'Europe/London'), at('2026-12-03T09:00:00Z'));
	assert.equal(nextDailyTime(at('2026-12-03T08:00:00Z'), '09:00', 'Asia/Tokyo'), at('2026-12-04T00:00:00Z'), '17:00 in Tokyo: tomorrow at 09:00 JST');
});

test('the local date is the zone\'s calendar day, not UTC\'s', () => {
	assert.equal(localDate(at('2026-12-04T03:00:00Z'), CENTRAL), '2026-12-03');
	assert.equal(localDate(at('2026-12-04T07:00:00Z'), CENTRAL), '2026-12-04');
	assert.equal(localDate(at('2026-12-04T03:00:00Z'), 'UTC'), '2026-12-04');
});

test('recognizes IANA time zones', () => {
	assert.equal(isTimeZone('America/Chicago'), true);
	assert.equal(isTimeZone('UTC'), true);
	assert.equal(isTimeZone('Central'), false);
	assert.equal(isTimeZone(''), false);
	assert.equal(isTimeZone(5), false);
});

test('a ttl source is refetched ttlSeconds after each fetch', () => {
	assert.equal(expiryOf({ ttlSeconds: 3600, refreshAt: null, retryUnchanged: false, timeZone: CENTRAL }, at('2026-12-03T16:00:00Z'), true, retry), at('2026-12-03T17:00:00Z'));
});

test('a daily source is refetched at its time, and only then', () => {
	assert.equal(expiryOf(daily, at('2026-12-03T14:00:00Z'), false, retry), at('2026-12-03T16:45:00Z'), 'fetched at 8:00, due at 10:45');
	assert.equal(expiryOf(daily, at('2026-12-03T14:00:00Z'), true, retry), at('2026-12-03T16:45:00Z'), 'unchanged before its time is normal');
	assert.equal(expiryOf(daily, at('2026-12-03T16:46:00Z'), false, retry), at('2026-12-04T16:45:00Z'), 'updated: tomorrow');
});

test('data unchanged after its time is checked again every retrySeconds, within the retry window', () => {
	assert.equal(expiryOf(daily, at('2026-12-03T16:46:00Z'), true, retry), at('2026-12-03T16:46:00Z') + 5 * MINUTE);
	assert.equal(expiryOf(daily, at('2026-12-03T18:44:00Z'), true, retry), at('2026-12-03T18:49:00Z'), 'last retry inside two hours');
	assert.equal(expiryOf(daily, at('2026-12-03T18:46:00Z'), true, retry), at('2026-12-04T16:45:00Z'), 'window over: wait for tomorrow');
});

test('an expired record is served while it refreshes only within its stale window', () => {
	const due = at('2026-12-03T16:45:00Z');
	assert.equal(servesStale(due, due + 60_000, 900), true);
	assert.equal(servesStale(due, due + 900_000, 900), true);
	assert.equal(servesStale(due, due + 900_001, 900), false, 'too old: the request waits for fresh data');
	assert.equal(servesStale(undefined, due, 900), false, 'a record without an expiry is never served stale');
});

test('a daily source that rarely changes is not retried when unchanged', () => {
	const office = { ttlSeconds: 0, refreshAt: '11:00', retryUnchanged: false, timeZone: CENTRAL };
	assert.equal(expiryOf(office, at('2026-12-03T17:01:00Z'), true, retry), at('2026-12-04T17:00:00Z'));
});

test('only a stored, valid record may be served while it refreshes', () => {
	assert.equal(isServableEntry({ value: { url: 'x' }, metadataFlags: 0 }), true);
	assert.equal(isServableEntry({ value: { url: 'x', sources: [] }, metadataFlags: 1 }), false, 'invalidated: a stub');
	assert.equal(isServableEntry({ value: { url: 'x' }, metadataFlags: 8 }), false, 'evicted');
	assert.equal(isServableEntry({ value: null }), false);
	assert.equal(isServableEntry(undefined), false);
});
