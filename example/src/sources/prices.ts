import { lastDailyTime, localDate, type SourceDefinition } from '@harperfast/donut-cache';
import { isPriceFile, PRICES_SOURCE, REGIONS, REQUEST_SOURCE } from '../site.ts';

// Key: a region. The site's price API answers one region per call.
export function pricesSource(apiOrigin: string): SourceDefinition {
	return {
		id: PRICES_SOURCE,
		// New prices are published daily at 09:00 in the configured time zone.
		defaultPolicy: { mode: 'scheduled', refreshAt: '09:00', retryUnchanged: true },
		async fetch(keys, request) {
			const regions = keys.filter((key) => REGIONS.has(key));
			const answers = await Promise.all(regions.map((region) => request.json(`${apiOrigin}/api/prices.json?region=${region}`)));
			const byKey = new Map<string, unknown>();
			regions.forEach((region, index) => {
				if (isPriceFile(answers[index])) byKey.set(region, answers[index]);
			});
			return byKey;
		},
		// A file dated before the latest 09:00 is yesterday's: it is still what the site shows, so it is served, and
		// checked again until today's arrives.
		isCurrent(data, now, policy) {
			if (!isPriceFile(data) || !policy.refreshAt) return true;
			return data.effectiveDate >= localDate(lastDailyTime(now, policy.refreshAt, policy.timeZone), policy.timeZone);
		},
	};
}

// The promo note needs only the request: never fetched.
export const requestSource: SourceDefinition = {
	id: REQUEST_SOURCE,
	defaultPolicy: { mode: 'local' },
};
