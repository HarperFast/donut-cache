import { parse, type HTMLElement } from 'node-html-parser';

// What the stored page keeps of the origin's HTML. Every removal defaults to on: the default output is for readers
// that run no scripts and apply no CSS (crawlers, AI agents, link previewers), for whom none of it is content. An app
// that serves readers who run the page's scripts turns off what they need.
export interface StripOptions {
	// <script> elements, except JSON-LD.
	scripts?: boolean;
	// <style> elements and stylesheet links.
	styles?: boolean;
	// preload, prefetch, modulepreload, preconnect and dns-prefetch links.
	resourceHints?: boolean;
	// data-* and on* attributes. Binders read them before stripping, so slots never need them.
	scriptAttributes?: boolean;
	// viewport, template and google-site-verification meta tags.
	browserMeta?: boolean;
	// SVGs with no accessible name.
	decorativeSvg?: boolean;
	// HTML comments.
	comments?: boolean;
	// Each whitespace run collapsed to one space, outside <pre>, <textarea> and <script>.
	collapseWhitespace?: boolean;
	// CSS selectors of blocks no visitor sees with the page as loaded (hidden search configuration, error and status
	// messages), which a reader applying no CSS would read as page text.
	neverShown?: readonly string[];
}

export type ResolvedStripOptions = Required<StripOptions>;

export const resolveStripOptions = (options: StripOptions = {}): ResolvedStripOptions => ({
	scripts: options.scripts ?? true,
	styles: options.styles ?? true,
	resourceHints: options.resourceHints ?? true,
	scriptAttributes: options.scriptAttributes ?? true,
	browserMeta: options.browserMeta ?? true,
	decorativeSvg: options.decorativeSvg ?? true,
	comments: options.comments ?? true,
	collapseWhitespace: options.collapseWhitespace ?? true,
	neverShown: [...(options.neverShown ?? [])],
});

const STYLE_LINK_RELS = new Set(['stylesheet']);
const RESOURCE_HINT_RELS = new Set(['preload', 'prefetch', 'modulepreload', 'preconnect', 'dns-prefetch']);
const BROWSER_META_NAMES = new Set(['viewport', 'template', 'google-site-verification']);
const PRESERVED_BLOCK = /<(pre|textarea|script)(?=[\s>/])[\s\S]*?<\/\1\s*>/gi;

const isJsonLd = (type: string | undefined): boolean => type?.trim().toLowerCase() === 'application/ld+json';

const hasRel = (rel: string | undefined, rels: Set<string>): boolean =>
	(rel ?? '')
		.toLowerCase()
		.split(/\s+/)
		.some((token) => rels.has(token));

const isDecorativeSvg = (svg: HTMLElement): boolean =>
	svg.getAttribute('aria-hidden') === 'true' ||
	(!svg.querySelector('title') && !svg.getAttribute('aria-label') && !svg.getAttribute('aria-labelledby'));

// comments: whether to keep comment nodes; binders and stripping see the page without them unless asked.
export function parseHtml(html: string, { comments = false }: { comments?: boolean } = {}): HTMLElement {
	return parse(html, {
		comment: comments,
		// Keeps an element its page leaves unclosed, as a browser does; by default the parser drops it with its attributes.
		parseNoneClosedTags: true,
		// <pre> is parsed as markup, as a browser does, so stripping reaches a script inside it.
		blockTextElements: { script: true, style: true, noscript: true, textarea: true },
	});
}

// Removes what the options name; comments are dropped when the page is parsed (parseHtml), not here.
export function stripPage(root: HTMLElement, options: StripOptions = {}): void {
	const strip = resolveStripOptions(options);
	if (strip.scripts) {
		for (const script of root.querySelectorAll('script')) if (!isJsonLd(script.getAttribute('type'))) script.remove();
	}
	if (strip.styles) for (const style of root.querySelectorAll('style')) style.remove();
	if (strip.neverShown.length) for (const block of root.querySelectorAll(strip.neverShown.join(', '))) block.remove();
	if (strip.styles || strip.resourceHints) {
		for (const link of root.querySelectorAll('link')) {
			const rel = link.getAttribute('rel');
			if ((strip.styles && hasRel(rel, STYLE_LINK_RELS)) || (strip.resourceHints && hasRel(rel, RESOURCE_HINT_RELS))) link.remove();
		}
	}
	if (strip.browserMeta) {
		for (const meta of root.querySelectorAll('meta')) if (BROWSER_META_NAMES.has((meta.getAttribute('name') ?? '').toLowerCase())) meta.remove();
	}
	if (strip.decorativeSvg) for (const svg of root.querySelectorAll('svg')) if (isDecorativeSvg(svg)) svg.remove();
	if (strip.scriptAttributes) for (const element of root.querySelectorAll('*')) removeScriptOnlyAttributes(element);
}

export function removeScriptOnlyAttributes(element: HTMLElement): void {
	for (const name of Object.keys(element.attributes)) {
		const lower = name.toLowerCase();
		if (lower.startsWith('data-') || lower.startsWith('on')) element.removeAttribute(name);
	}
}

// Collapses each whitespace run to one space, so text renders the same and words stay separated.
export function collapseWhitespace(html: string): string {
	let collapsed = '';
	let copiedUpTo = 0;
	for (const match of html.matchAll(PRESERVED_BLOCK)) {
		collapsed += html.slice(copiedUpTo, match.index).replace(/\s+/g, ' ') + match[0];
		copiedUpTo = match.index + match[0].length;
	}
	return (collapsed + html.slice(copiedUpTo).replace(/\s+/g, ' ')).trim();
}

// HTML a binder inserts after the page was stripped (API rich text, authored data-* fragments) is stripped the same way.
export function strippedHtml(html: string, options: StripOptions = {}): string {
	const strip = resolveStripOptions(options);
	const root = parseHtml(html, { comments: !strip.comments });
	stripPage(root, strip);
	const serialized = root.toString();
	return strip.collapseWhitespace ? collapseWhitespace(serialized) : serialized;
}
