import { renderElementHtml, type Binder, type FoundSlot } from '@harperfast/donut-cache';
import { isPriceFile, PRICES_SOURCE, REGIONS } from '../site.ts';

interface Offer {
	sku?: string;
	price?: string;
	priceCurrency?: string;
}

interface Product {
	offers: Offer[];
	[field: string]: unknown;
}

const productOf = (json: string): Product | null => {
	try {
		const value = JSON.parse(json) as Partial<Product> | null;
		return value?.['@type'] === 'Product' && Array.isArray(value.offers) ? (value as Product) : null;
	} catch {
		return null;
	}
};

// JSON in a script element, with "<" escaped so no value can close the element.
const scriptJson = (value: unknown): string => JSON.stringify(value).replace(/</g, '\\u003c');

// The page's Product JSON-LD, whose offers the site's script prices for the region.
export const productJsonLdBinder: Binder = {
	id: 'productJsonLd',
	source: PRICES_SOURCE,

	find(root) {
		const pageRegion = root.querySelector('body')?.getAttribute('data-default-region') ?? '';
		const found: FoundSlot[] = [];
		for (const script of root.querySelectorAll('script[type="application/ld+json"]')) {
			if (!productOf(script.innerHTML)) continue;
			found.push({
				element: script,
				binder: productJsonLdBinder.id,
				source: PRICES_SOURCE,
				key: '{region}',
				params: REGIONS.has(pageRegion) ? { default_region: pageRegion } : {},
			});
		}
		return found;
	},

	// As the site's script does: each offer gets monthly.toFixed(2) and the file's currency, and an offer whose plan the
	// region's file lacks keeps the site's "--". The app's isUnfilled check (jsonLd.ts) catches that, and the block is
	// served without offers, its withheld form.
	render(slot, data) {
		const product = productOf(slot.innerHtml);
		if (!product) return slot.fallbackHtml;
		if (!isPriceFile(data) || !data.currency) {
			const { offers: _offers, ...withoutOffers } = product;
			return renderElementHtml(slot.tag, slot.attributes, scriptJson(withoutOffers));
		}
		const offers = product.offers.map((offer) => {
			const monthly = data.plans[offer.sku ?? '']?.monthly;
			return typeof monthly === 'number' && Number.isFinite(monthly) ? { ...offer, price: monthly.toFixed(2), priceCurrency: data.currency } : offer;
		});
		return renderElementHtml(slot.tag, slot.attributes, scriptJson({ ...product, offers }));
	},
};
