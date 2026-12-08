import { escapeHtml, parseHtml, renderElementHtml, type Binder, type FoundSlot, type SlotSpec } from '@harperfast/donut-cache';
import { isPriceFile, PRICES_SOURCE, REGIONS } from '../site.ts';
import { withoutSentenceOf } from './sentences.ts';

const monthlyOf = (slot: SlotSpec, data: unknown): number | undefined =>
	isPriceFile(data) ? data.plans[String(slot.params.plan)]?.monthly : undefined;

// The site writes '$' + Math.round(monthly): right only while the price is whole dollars.
const siteText = (monthly: number): string => `$${Math.round(monthly)}`;
const intendedText = (monthly: number): string => (Number.isInteger(monthly) ? `$${monthly}` : `$${monthly.toFixed(2)}`);

const withheld = (slot: SlotSpec): string => renderElementHtml(slot.tag, slot.attributes, withoutSentenceOf(slot.innerHtml, '.plan-price'));

export const planPriceBinder: Binder = {
	id: 'planPrice',
	source: PRICES_SOURCE,

	// The slot is the whole line, so the withheld form can drop the price's sentence.
	find(root) {
		const pageRegion = root.querySelector('body')?.getAttribute('data-default-region') ?? '';
		const found: FoundSlot[] = [];
		for (const price of root.querySelectorAll('.plan-price[data-plan]')) {
			const line = price.closest('p');
			if (!line) continue;
			found.push({
				element: line,
				binder: planPriceBinder.id,
				source: PRICES_SOURCE,
				key: '{region}',
				params: { plan: price.getAttribute('data-plan') ?? '', ...(REGIONS.has(pageRegion) ? { default_region: pageRegion } : {}) },
			});
		}
		return found;
	},

	render(slot, data) {
		const monthly = monthlyOf(slot, data);
		if (monthly === undefined || !Number.isFinite(monthly) || siteText(monthly) !== intendedText(monthly)) return withheld(slot);
		const root = parseHtml(slot.innerHtml);
		root.querySelector('.plan-price')?.set_content(escapeHtml(intendedText(monthly)));
		return renderElementHtml(slot.tag, slot.attributes, root.toString());
	},

	divergence(slot, data) {
		const monthly = monthlyOf(slot, data);
		if (monthly === undefined || siteText(monthly) === intendedText(monthly)) return null;
		return { component: `planPrice ${slot.params.plan}`, site: siteText(monthly), intended: intendedText(monthly) };
	},
};
