import { renderElement, type Binder, type FoundSlot } from '@harperfast/donut-cache';
import { isNotice, NOTICES_SOURCE, REGIONS } from '../site.ts';

// The region's service notice, which the site's script shows by removing hidden; a region with none shows nothing.
export const regionNoticeBinder: Binder = {
	id: 'regionNotice',
	source: NOTICES_SOURCE,

	find(root) {
		const pageRegion = root.querySelector('body')?.getAttribute('data-default-region') ?? '';
		return root.querySelectorAll('p.region-notice').map((element): FoundSlot => ({
			element,
			binder: regionNoticeBinder.id,
			source: NOTICES_SOURCE,
			key: '{region}',
			params: REGIONS.has(pageRegion) ? { default_region: pageRegion } : {},
		}));
	},

	render(slot, data) {
		if (!isNotice(data) || data.text === null) return '';
		const attributes = slot.attributes.filter(([name]) => name.toLowerCase() !== 'hidden');
		return renderElement(slot.tag, attributes, data.text);
	},
};
