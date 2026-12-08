import { nextDailyTime } from './schedule.ts';

// Pages whose path matches a rule refresh on their own schedule rather than pages.refreshSeconds.
export interface PageGroup {
	name: string;
	// Tested against the page's path and allowlisted query, e.g. /rates/cd.html.
	pattern: RegExp;
	refreshSeconds?: number;
	// "HH:MM" in timeZone: the group's pages are refetched daily at this time.
	refreshAt?: string;
	timeZone: string;
	// Use the origin's Cache-Control max-age (s-maxage first), clamped to these bounds, when it sends one.
	originMaxAge?: { min: number; max: number };
}

export interface PageRefreshSettings {
	pageGroups: readonly PageGroup[];
	pageRefreshSeconds: number;
}

const pathOf = (url: string): string => {
	const parsed = new URL(url);
	return `${parsed.pathname}${parsed.search}`;
};

// The first group whose pattern matches the page, or undefined.
export function groupOf(url: string, groups: readonly PageGroup[]): PageGroup | undefined {
	if (groups.length === 0) return undefined;
	const path = pathOf(url);
	return groups.find((group) => group.pattern.test(path));
}

// Seconds a shared cache may keep the response: s-maxage, else max-age; 0 when the origin forbids keeping it; null when
// it says nothing usable.
export function originMaxAgeOf(cacheControl: string | null | undefined): number | null {
	if (!cacheControl) return null;
	const directives = new Map<string, string>();
	for (const part of cacheControl.toLowerCase().split(',')) {
		const [name, value = ''] = part.trim().split('=');
		if (name) directives.set(name.trim(), value.trim().replace(/^"|"$/g, ''));
	}
	if (directives.has('no-store') || directives.has('no-cache') || directives.has('private')) return 0;
	for (const name of ['s-maxage', 'max-age']) {
		const value = directives.get(name);
		if (value !== undefined && /^\d+$/.test(value)) return Number(value);
	}
	return null;
}

// When a stored page is due to be refetched. An origin max-age never runs past the group's daily time, so the first
// request after that time refetches even with the background job off.
export function pageExpiry(url: string, fetchedAt: number, cacheControl: string | null, settings: PageRefreshSettings): number {
	const group = groupOf(url, settings.pageGroups);
	const daily = group?.refreshAt ? nextDailyTime(fetchedAt, group.refreshAt, group.timeZone) : Infinity;
	if (group?.originMaxAge) {
		const maxAge = originMaxAgeOf(cacheControl);
		if (maxAge !== null) return Math.min(daily, fetchedAt + Math.min(group.originMaxAge.max, Math.max(group.originMaxAge.min, maxAge)) * 1000);
	}
	if (group?.refreshAt) return daily;
	return fetchedAt + (group?.refreshSeconds ?? settings.pageRefreshSeconds) * 1000;
}
