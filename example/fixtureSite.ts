import { readFileSync } from 'node:fs';

// The example site's origin, from the files under site/: what both the tests' fake fetch and fixtureOrigin.ts serve.
const SITE = new URL('./site/', import.meta.url);

export interface SiteResponse {
	status: number;
	contentType: string;
	body: string;
}

const read = (path: string): string | null => {
	try {
		return readFileSync(new URL(path, SITE), 'utf8');
	} catch {
		return null;
	}
};

export function siteResponse(url: URL): SiteResponse {
	if (url.pathname === '/api/prices.json') {
		const region = url.searchParams.get('region') ?? '';
		const body = /^[a-z]{2}$/.test(region) ? read(`api/prices-${region}.json`) : null;
		return body === null ? { status: 404, contentType: 'application/json', body: '{"error":"no such region"}' } : { status: 200, contentType: 'application/json', body };
	}
	// The site answers a missing page with 200 and its not-found page, as some sites do.
	const page = /^\/[a-z0-9-]+\.html$/.test(url.pathname) ? read(url.pathname.slice(1)) : null;
	return { status: 200, contentType: 'text/html; charset=utf-8', body: page ?? read('not-found.html') ?? '' };
}
