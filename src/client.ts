// Who a request is from, for metrics and the x-harper-client-category header: never part of a page's cache key, and
// never a reason to show a page's reader different values. An output that reads it is versioned by it.
export interface ClientClass {
	name: string;
	category: string;
	device?: string;
}

export interface ClientCategoryRule {
	category: string;
	pattern: RegExp;
}

// What an app's classify hook reads: a request header's first value, or null.
export interface ClientRequest {
	header(name: string): string | null;
}

// An app's own classification, given the default one; for an edge that sends its verdict in its own format.
export type ClassifyClient = (request: ClientRequest, fallback: ClientClass) => ClientClass;

// The default rules: AI agents by what their fetch is for, training a model, indexing for AI search, or answering a
// person who is waiting. Live fetches answer a person directly, so they are reported separately.
export const AI_AGENT_CATEGORIES: readonly ClientCategoryRule[] = [
	{ category: 'live', pattern: /ChatGPT-User|Claude-User|Perplexity-User|MistralAI-User|meta-externalfetcher|DuckAssistBot/i },
	{ category: 'search', pattern: /OAI-SearchBot|Claude-SearchBot|PerplexityBot|YouBot|Amazonbot|Applebot(?!-Extended)/i },
	{ category: 'training', pattern: /GPTBot|ClaudeBot|anthropic-ai|CCBot|Bytespider|meta-externalagent|cohere-ai|Google-Extended|Applebot-Extended/i },
];

// Labels become analytics dimensions, each value its own series, and some a response header: short printable text.
const PRINTABLE = /^[\x20-\x7e]+$/;
// Longer, so an app can label pages by path from a fixed list.
export const PAGE_LABEL_LENGTH = 256;

export const metricLabel = (value: unknown, fallback: string, maxLength = 64): string => {
	const text = typeof value === 'string' ? value.trim() : '';
	return text.length <= maxLength && PRINTABLE.test(text) ? text : fallback;
};

// The first rule matching the edge's client name, then the user agent; 'other' when none does.
export function categoryOf(rules: readonly ClientCategoryRule[], ...names: (string | null | undefined)[]): string {
	for (const name of names) {
		if (!name) continue;
		for (const { category, pattern } of rules) if (pattern.test(name)) return category;
	}
	return 'other';
}

export function classifyClient(
	request: ClientRequest,
	settings: { clientNameHeader: string; clientCategories: readonly ClientCategoryRule[] },
	classify?: ClassifyClient
): ClientClass {
	const name = metricLabel(request.header(settings.clientNameHeader), 'unknown');
	const fallback = { name, category: categoryOf(settings.clientCategories, name, request.header('user-agent')) };
	if (!classify) return fallback;
	try {
		const chosen: ClientClass | undefined = classify(request, fallback);
		const chosenName = metricLabel(chosen?.name, fallback.name);
		const category = metricLabel(chosen?.category, fallback.category);
		const device = chosen?.device;
		return device === undefined ? { name: chosenName, category } : { name: chosenName, category, device: metricLabel(device, 'unknown') };
	} catch {
		// Classification feeds metrics only; a failing classifier must not fail the request.
		return fallback;
	}
}
