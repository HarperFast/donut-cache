// Some sites answer a missing page with 200 and their "Page not found" page, whose canonical link gives it away; an app's
// isNotFound can test for it with this. Storing that as the page would serve it until the page's next refresh.
const LINK_TAG = /<link\b[^>]*>/gi;
const ATTRIBUTE = /(?:^|\s)([^\s"'=<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function attributesOf(tag: string): Map<string, string> {
	const attributes = new Map<string, string>();
	for (const [, name, double, single, bare] of tag.slice(5).matchAll(ATTRIBUTE)) {
		const key = name.toLowerCase();
		if (!attributes.has(key)) attributes.set(key, double ?? single ?? bare ?? '');
	}
	return attributes;
}

// Whether a <link rel="canonical"> in the page has an href the pattern matches. Read without parsing the page, which
// isNotFound runs on before any template is built.
export function canonicalLinkMatches(html: string, pattern: RegExp): boolean {
	for (const [tag] of html.matchAll(LINK_TAG)) {
		const attributes = attributesOf(tag);
		const rel = (attributes.get('rel') ?? '').toLowerCase().split(/\s+/);
		if (!rel.includes('canonical')) continue;
		pattern.lastIndex = 0;
		if (pattern.test(attributes.get('href') ?? '')) return true;
	}
	return false;
}
