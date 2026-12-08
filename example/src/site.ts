// What the example site's own script (prices.js) does, which the binders reproduce on the server:
// - reads the region from ?region= (us, ca), else the page's data-default-region, else us;
// - fetches /api/prices.json?region=<region> and writes each plan's monthly price into .plan-price as
//   '$' + Math.round(monthly), and the file's effectiveDate into .price-date as "December 4, 2026";
// - shows .promo-note when the URL carries a ?promo= code;
// - shows .price-error only when the price API fails (CSS hides it otherwise);
// - writes each Product JSON-LD offer's price as monthly.toFixed(2) with the file's currency, leaving "--" for a plan the
//   region's file lacks;
// - shows .region-notice with the region's service notice, when it has one.
import type { StripOptions } from '@harperfast/donut-cache';

export const REGIONS: ReadonlySet<string> = new Set(['us', 'ca']);

export const PRICES_SOURCE = 'prices';
export const REQUEST_SOURCE = 'request';
export const NOTICES_SOURCE = 'notices';

export const STRIP: StripOptions = { neverShown: ['.price-error'] };

export interface PlanPrice {
	monthly: number;
}

export interface PriceFile {
	region: string;
	currency?: string;
	effectiveDate: string;
	plans: Record<string, PlanPrice>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export interface Notice {
	text: string | null;
}

export const isNotice = (value: unknown): value is Notice =>
	isRecord(value) && (value.text === null || (typeof value.text === 'string' && value.text.trim() !== '' && value.text.length <= 280));

// A file worth storing has a date and at least one plan with a price; anything else keeps the last good file.
export const isPriceFile = (value: unknown): value is PriceFile =>
	isRecord(value) &&
	typeof value.effectiveDate === 'string' &&
	/^\d{4}-\d{2}-\d{2}$/.test(value.effectiveDate) &&
	isRecord(value.plans) &&
	Object.values(value.plans).some((plan) => isRecord(plan) && typeof plan.monthly === 'number' && Number.isFinite(plan.monthly));
