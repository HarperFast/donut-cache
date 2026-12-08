import { renderElementHtml, type Binder } from '@harperfast/donut-cache';
import { REQUEST_SOURCE } from '../site.ts';

// Shown only when the URL carries a promo code, and the same for every code: the promo parameter's version is whether
// one is present, so all promo URLs share one rendered copy.
export const promoNoteBinder: Binder = {
	id: 'promoNote',
	source: REQUEST_SOURCE,

	find(root) {
		return root.querySelectorAll('p.promo-note').map((element) => ({
			element,
			binder: promoNoteBinder.id,
			source: REQUEST_SOURCE,
			key: 'promo-note',
			params: {},
			reads: ['promo'],
		}));
	},

	render(slot, _data, _key, request) {
		if (!request.promo) return '';
		const attributes = slot.attributes.filter(([name]) => name.toLowerCase() !== 'style');
		return renderElementHtml(slot.tag, attributes, slot.innerHtml);
	},
};
