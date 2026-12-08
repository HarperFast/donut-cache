const JSON_LD = /<script\b[^>]*\btype="application\/ld\+json"[^>]*>([\s\S]*?)<\/script\s*>/gi;
const PRICE = /^\d+\.\d{2}$/;

function offersIn(value: unknown, offers: Record<string, unknown>[] = []): Record<string, unknown>[] {
	if (Array.isArray(value)) for (const item of value) offersIn(item, offers);
	else if (typeof value === 'object' && value !== null) {
		const record = value as Record<string, unknown>;
		if (record['@type'] === 'Offer') offers.push(record);
		for (const field of Object.values(record)) offersIn(field, offers);
	}
	return offers;
}

// The app's isUnfilled check. The site's script writes prices into its JSON-LD as well as its text, and the plugin's
// own checks read only text a reader sees; this reads each JSON-LD block a slot renders as data: it must parse, and
// every offer must carry a price and a currency.
export function jsonLdUnfilled(html: string): boolean {
	for (const [, body] of html.matchAll(JSON_LD)) {
		let data: unknown;
		try {
			data = JSON.parse(body);
		} catch {
			return true;
		}
		if (offersIn(data).some((offer) => !PRICE.test(String(offer.price)) || typeof offer.priceCurrency !== 'string')) return true;
	}
	return false;
}
