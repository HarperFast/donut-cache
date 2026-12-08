const MINUTE = 60_000;
const CLOCK_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const isClockTime = (value: unknown): value is string => typeof value === 'string' && CLOCK_TIME.test(value);

export function isTimeZone(value: unknown): value is string {
	if (typeof value !== 'string' || !value) return false;
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: value });
		return true;
	} catch {
		return false;
	}
}

function offsetMs(at: number, timeZone: string): number {
	const name =
		new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(at).find((part) => part.type === 'timeZoneName')
			?.value ?? 'GMT';
	const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
	return match ? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) * MINUTE : 0;
}

// The instant the zone's clock reads hh:mm on the local date of `at`, shifted by dayOffset days. The offset is taken at
// the target instant, so a daylight-saving change between `at` and the target is accounted for.
function atClockTime(at: number, clockTime: string, dayOffset: number, timeZone: string): number {
	const [, hours, minutes] = CLOCK_TIME.exec(clockTime) ?? [];
	const local = new Date(at + offsetMs(at, timeZone));
	const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + dayOffset, Number(hours), Number(minutes));
	return wall - offsetMs(wall - offsetMs(at, timeZone), timeZone);
}

export function nextDailyTime(at: number, clockTime: string, timeZone: string): number {
	const today = atClockTime(at, clockTime, 0, timeZone);
	return today > at ? today : atClockTime(at, clockTime, 1, timeZone);
}

export function lastDailyTime(at: number, clockTime: string, timeZone: string): number {
	const today = atClockTime(at, clockTime, 0, timeZone);
	return today <= at ? today : atClockTime(at, clockTime, -1, timeZone);
}

// The zone's calendar date at `at`, as YYYY-MM-DD.
export const localDate = (at: number, timeZone: string): string =>
	new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);

export interface RetryTiming {
	retrySeconds: number;
	retryWindowSeconds: number;
}

export interface RefreshPolicy {
	ttlSeconds: number;
	refreshAt: string | null;
	retryUnchanged: boolean;
	timeZone: string;
}

// When data fetched at fetchedAt should be fetched again. A source with a daily refresh time is refetched at that time
// and not before. The publisher's update can land after its stated time, so data that hasn't changed yet is checked
// again every retrySeconds until it does, for at most retryWindowSeconds after the stated time.
export function expiryOf(policy: RefreshPolicy, fetchedAt: number, unchanged: boolean, retry: RetryTiming): number {
	if (!isClockTime(policy.refreshAt)) return fetchedAt + policy.ttlSeconds * 1000;
	const next = nextDailyTime(fetchedAt, policy.refreshAt, policy.timeZone);
	const sinceScheduled = fetchedAt - lastDailyTime(fetchedAt, policy.refreshAt, policy.timeZone);
	if (policy.retryUnchanged && unchanged && sinceScheduled < retry.retryWindowSeconds * 1000) {
		return Math.min(next, fetchedAt + retry.retrySeconds * 1000);
	}
	return next;
}

// Whether an expired cache record may still be served while its refresh runs in the background: only within
// staleSeconds of its due refresh. Past that, the request waits for fresh data.
export const servesStale = (expiresAt: unknown, now: number, staleSeconds: number): boolean =>
	typeof expiresAt === 'number' && now <= expiresAt + staleSeconds * 1000;

export interface CacheEntry {
	value?: unknown;
	expiresAt?: number;
	metadataFlags?: number;
}

const INVALIDATED = 1;
const EVICTED = 8;

// Harper also consults the stale-while-revalidate hook for invalidated and evicted records; an invalidated page is a
// stub, so only a stored, valid record may be served while it refreshes.
export const isServableEntry = (entry: CacheEntry | undefined): boolean =>
	entry?.value != null && ((entry.metadataFlags ?? 0) & (INVALIDATED | EVICTED)) === 0;
