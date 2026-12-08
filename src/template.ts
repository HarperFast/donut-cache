import { TextNode, type HTMLElement } from 'node-html-parser';
import { collapseWhitespace, parseHtml, resolveStripOptions, stripPage, type StripOptions } from './strip.ts';
import type { ParamValues } from './params.ts';

// A slot replaces one whole element: the site's scripts change its attributes as well as its text.
export interface SlotSpec {
	binder: string;
	source: string;
	key: string;
	tag: string;
	attributes: [string, string][];
	innerHtml: string;
	fallbackHtml: string;
	params: Record<string, string | number | boolean>;
	// Request parameters the binder reads while rendering this slot, beyond those in its key.
	reads?: string[];
}

export interface PageTemplate {
	segments: string[];
	slots: SlotSpec[];
	sources: string[];
}

export interface FoundSlot {
	element: HTMLElement;
	binder: string;
	source: string;
	// May name request parameters, e.g. "cd:{zipcode}"; see RequestParams.resolveKey.
	key: string;
	params: Record<string, string | number | boolean>;
	// Request parameters render reads (for a promo banner, ['promo']). Render sees only these, and the content version
	// carries each one's version, so a body rendered for one value is never served for another.
	reads?: string[];
}

// A value the site's own script would show wrongly, which the binder therefore withholds.
export interface SiteDivergence {
	component: string;
	site: string;
	intended: string;
}

export interface Binder {
	id: string;
	source: string;
	find(root: HTMLElement, pageUrl: string): FoundSlot[];
	// data is undefined when the slot has no usable data (source off, value missing or too old): render the withheld
	// form then, the component without its values. key is the slot's key resolved for this request; request holds the
	// slot's reads. null keeps the origin's markup, which is right only for a slot whose markup is already correct.
	render(slot: SlotSpec, data: unknown, key: string, request: ParamValues): string | null;
	// Where the site's script and the intended reading of data differ for this slot: render withholds such a value, and
	// this reports it so the site owner can be told.
	divergence?(slot: SlotSpec, data: unknown): SiteDivergence | null;
}

const MARKER = '\u0001';
const MARKER_PATTERN = /\u0001(\d+)\u0001/;

const escapeText = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Safe in text and in a double-quoted attribute.
export const escapeHtml = (value: string): string => escapeText(value).replace(/"/g, '&quot;');

const renderAttributes = (attributes: [string, string][]): string =>
	attributes.map(([name, value]) => (value === '' ? ` ${name}` : ` ${name}="${escapeHtml(value)}"`)).join('');

export function renderElement(tag: string, attributes: [string, string][], text: string): string {
	return `<${tag}${renderAttributes(attributes)}>${escapeText(text)}</${tag}>`;
}

export function renderVoidElement(tag: string, attributes: [string, string][]): string {
	return `<${tag}${renderAttributes(attributes)}>`;
}

export function renderElementHtml(tag: string, attributes: [string, string][], innerHtml: string): string {
	return `<${tag}${renderAttributes(attributes)}>${innerHtml}</${tag}>`;
}

// Binders read data-* attributes, so they run before stripping; the last binder to claim an element wins, as on the site.
// A claim inside another claimed element is dropped: the outer slot replaces the whole element, so the inner one's
// marker would never reach the page. The outer binder renders what is inside it.
function outermost(claimed: Map<HTMLElement, FoundSlot>): Map<HTMLElement, FoundSlot> {
	const kept = new Map<HTMLElement, FoundSlot>();
	for (const [element, found] of claimed) {
		let inner = false;
		for (let node = element.parentNode; node && !inner; node = node.parentNode) inner = claimed.has(node);
		if (!inner) kept.set(element, found);
	}
	return kept;
}

export function buildTemplate(html: string, pageUrl: string, binders: readonly Binder[], options: StripOptions = {}): PageTemplate {
	const strip = resolveStripOptions(options);
	const tidy = strip.collapseWhitespace ? collapseWhitespace : (markup: string): string => markup;
	// The slot marker must not occur in the page itself; it is a control character no page text needs.
	const root = parseHtml(html.replaceAll(MARKER, ''), { comments: !strip.comments });
	const found = new Map<HTMLElement, FoundSlot>();
	for (const binder of binders) {
		for (const slot of binder.find(root, pageUrl)) found.set(slot.element, slot);
	}
	const claimed = outermost(found);
	stripPage(root, strip);

	const slots: SlotSpec[] = [];
	for (const found of claimed.values()) {
		const element = found.element;
		slots.push({
			binder: found.binder,
			source: found.source,
			key: found.key,
			tag: element.rawTagName.toLowerCase(),
			attributes: Object.entries(element.attributes),
			innerHtml: tidy(element.innerHTML),
			fallbackHtml: tidy(element.outerHTML),
			params: found.params,
			...(found.reads?.length ? { reads: [...new Set(found.reads)].sort() } : {}),
		});
		element.replaceWith(new TextNode(`${MARKER}${slots.length - 1}${MARKER}`, element.parentNode));
	}

	const parts = tidy(root.toString()).split(MARKER_PATTERN);
	const segments: string[] = [];
	const ordered: SlotSpec[] = [];
	for (let i = 0; i < parts.length; i++) {
		if (i % 2 === 0) segments.push(parts[i]);
		else ordered.push(slots[Number(parts[i])]);
	}
	return { segments, slots: ordered, sources: [...new Set(ordered.map((slot) => slot.source))].sort() };
}

export function renderTemplate(template: PageTemplate, renderSlot: (slot: SlotSpec, index: number) => string): string {
	let html = template.segments[0];
	for (let i = 0; i < template.slots.length; i++) html += renderSlot(template.slots[i], i) + template.segments[i + 1];
	return html;
}
