import { escapeHtml, parseHtml, renderElementHtml, type Binder, type FoundSlot } from '@harperfast/donut-cache';
import { isPriceFile, PRICES_SOURCE, REGIONS } from '../site.ts';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const dateText = (isoDate: string): string => {
	const [year, month, day] = isoDate.split('-').map(Number);
	return `${MONTHS[month - 1]} ${day}, ${year}`;
};

export const priceDateBinder: Binder = {
	id: 'priceDate',
	source: PRICES_SOURCE,

	find(root) {
		const pageRegion = root.querySelector('body')?.getAttribute('data-default-region') ?? '';
		return root.querySelectorAll('.price-date').flatMap((date): FoundSlot[] => {
			const line = date.closest('p');
			if (!line) return [];
			const params: FoundSlot['params'] = REGIONS.has(pageRegion) ? { default_region: pageRegion } : {};
			return [{ element: line, binder: priceDateBinder.id, source: PRICES_SOURCE, key: '{region}', params }];
		});
	},

	// The line says nothing but the date, so without one it goes whole.
	render(slot, data) {
		if (!isPriceFile(data)) return '';
		const root = parseHtml(slot.innerHtml);
		root.querySelector('.price-date')?.replaceWith(escapeHtml(dateText(data.effectiveDate)));
		return renderElementHtml(slot.tag, slot.attributes, root.toString());
	},
};
