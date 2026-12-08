import type { OutputDefinition } from '@harperfast/donut-cache';
import { isPriceFile, PRICES_SOURCE } from '../site.ts';

// GET /offers?region=ca: the region's plan prices as JSON, from the same stored price file the pages are filled from.
export const offersOutput: OutputDefinition = {
	name: 'offers',
	path: '/offers',
	contentType: 'application/json; charset=utf-8',
	async render(context) {
		const region = context.param('region') ?? 'us';
		const file = (await context.values(PRICES_SOURCE, [region])).get(region);
		if (!isPriceFile(file)) return JSON.stringify({ region, offers: [] });
		const offers = Object.entries(file.plans)
			.filter(([, plan]) => Number.isFinite(plan.monthly))
			.map(([plan, { monthly }]) => ({ plan, monthly, currency: file.currency ?? null }));
		return JSON.stringify({ region, effectiveDate: file.effectiveDate, offers });
	},
};
