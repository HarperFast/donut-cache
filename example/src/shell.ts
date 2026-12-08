import { canonicalLinkMatches, type RequestParam, type ShellAppExport } from '@harperfast/donut-cache';
import { planPriceBinder } from './binders/planPrice.ts';
import { priceDateBinder } from './binders/priceDate.ts';
import { productJsonLdBinder } from './binders/productJsonLd.ts';
import { promoNoteBinder } from './binders/promoNote.ts';
import { regionNoticeBinder } from './binders/regionNotice.ts';
import { jsonLdUnfilled } from './jsonLd.ts';
import { offersOutput } from './outputs/offers.ts';
import { noticesSource } from './sources/notices.ts';
import { pricesSource, requestSource } from './sources/prices.ts';
import { REGIONS, STRIP } from './site.ts';

const regionParam: RequestParam = {
	name: 'region',
	read: (query) => {
		const region = query.get('region')?.trim().toLowerCase() ?? '';
		return REGIONS.has(region) ? region : null;
	},
	default: 'us',
};

const promoParam: RequestParam = {
	name: 'promo',
	read: (query) => {
		const promo = query.get('promo')?.trim().toUpperCase() ?? '';
		return /^[A-Z0-9]{3,12}$/.test(promo) ? promo : null;
	},
	version: (value) => (value ? 'yes' : 'no'),
};

function httpsOrigin(value: unknown): string {
	const origin = typeof value === 'string' ? value.replace(/\/+$/, '') : '';
	if (!/^https:\/\/[^/?#]+$/.test(origin)) throw new Error(`example app: appOptions.apiOrigin must be an https origin, got '${String(value)}'`);
	return origin;
}

// config.yaml names this module as the plugin's appModule; appOptions arrive as options.
export const shellApp: ShellAppExport = ({ options }) => ({
	binders: [planPriceBinder, priceDateBinder, promoNoteBinder, productJsonLdBinder, regionNoticeBinder],
	sources: [pricesSource(httpsOrigin(options.apiOrigin)), requestSource, noticesSource],
	params: [regionParam, promoParam],
	strip: STRIP,
	placeholders: [/!priceDate/],
	isUnfilled: jsonLdUnfilled,
	outputs: [offersOutput],
	isNotFound: (html) => canonicalLinkMatches(html, /\/not-found\.html(?:[?#]|$)/),
	templateCode: { files: [new URL('./binders/', import.meta.url), new URL('./site.ts', import.meta.url)] },
});
