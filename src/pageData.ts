import { shortHash } from './hash.ts';
import { RequestParams, type ParamValues } from './params.ts';
import type { Binder, PageTemplate, SlotSpec } from './template.ts';
import { renderTemplate } from './template.ts';

// local: the slot needs only its resolved key (e.g. the request's ZIP code), never fetched data.
// pushed: a feed writes the rows (push), and the plugin never fetches them.
export type SourceMode = 'scheduled' | 'perRequest' | 'pushed' | 'off' | 'local';
export type PageKind = 'static' | 'scheduled' | 'pushed' | 'perRequest';

export const SOURCE_MODES: ReadonlySet<SourceMode> = new Set(['scheduled', 'perRequest', 'pushed', 'off', 'local']);

export interface SourcePolicy {
	mode: SourceMode;
	// Refetch this long after a fetch, unless refreshAt is set. For a pushed source: how long a pushed value stays good
	// when the feed sends no validUntil with it.
	ttlSeconds: number;
	// "HH:MM" in timeZone: refetch daily at this time (see expiryOf).
	refreshAt: string | null;
	// For a daily source whose content changes every day: if it is unchanged at refreshAt, the publisher's update is
	// late, so check again until it changes. Off for data that rarely changes.
	retryUnchanged: boolean;
	// How long past its due refresh the last good data may stand in while refreshes fail, before it is withheld.
	staleSeconds: number;
	// The zone refreshAt is read in.
	timeZone: string;
}

export interface Snapshot {
	data: unknown;
	fetchedAt: number;
	version: string;
	// When the data was due to be refetched.
	expiresAt: number;
}

export interface SourceAccess {
	policy(source: string): SourcePolicy | Promise<SourcePolicy>;
	scheduled(source: string, key: string): Promise<Snapshot | undefined>;
	perRequest(source: string, keys: string[], policy: SourcePolicy): Promise<Map<string, unknown>>;
	// A pushed row as a snapshot: expiresAt is its validUntil, else its observation time plus the policy's ttlSeconds.
	pushed(source: string, key: string, policy: SourcePolicy): Promise<Snapshot | undefined>;
}

// Values a page leaves out because they could not be loaded or are older than their source allows; key is null when
// a per-request fetch or the policy lookup failed for all of a source's keys.
export interface Withheld {
	source: string;
	key: string | null;
	reason: string;
}

export interface PageData {
	kind: PageKind;
	versions: string[];
	values: Map<string, Map<string, unknown>>;
	slotKeys: string[];
	request: ParamValues;
	withheld: Withheld[];
}

const NO_PARAMS = new RequestParams();

const keysBySource = (slots: SlotSpec[], slotKeys: string[]): Map<string, string[]> => {
	const keys = new Map<string, Set<string>>();
	slots.forEach((slot, index) => {
		let sourceKeys = keys.get(slot.source);
		if (!sourceKeys) keys.set(slot.source, (sourceKeys = new Set()));
		sourceKeys.add(slotKeys[index]);
	});
	return new Map([...keys].map(([source, set]) => [source, [...set].sort()]));
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const KIND_ORDER: PageKind[] = ['static', 'scheduled', 'pushed', 'perRequest'];
const moreDynamic = (a: PageKind, b: PageKind): PageKind => (KIND_ORDER.indexOf(a) >= KIND_ORDER.indexOf(b) ? a : b);

export interface SourceResult {
	source: string;
	kind: PageKind;
	versions: string[];
	values: Map<string, unknown> | null;
	withheld: Withheld[];
}

export async function resolveSource(source: string, keys: string[], access: SourceAccess, clock: () => number): Promise<SourceResult> {
	const result: SourceResult = { source, kind: 'static', versions: [], values: null, withheld: [] };
	const withhold = (key: string | null, reason: string): void => {
		result.withheld.push({ source, key, reason });
		result.versions.push(key === null ? `${source}:withheld` : `${source}:${key}:withheld`);
	};
	let policy: SourcePolicy;
	try {
		policy = await access.policy(source);
	} catch (error) {
		withhold(null, `policy failed: ${messageOf(error)}`);
		return result;
	}
	if (policy.mode === 'off') {
		result.versions.push(`${source}:off`);
		return result;
	}
	if (policy.mode === 'local') {
		result.versions.push(`${source}:${keys.join(',')}`);
		return result;
	}
	if (policy.mode === 'perRequest') {
		result.kind = 'perRequest';
		let fetched: Map<string, unknown>;
		try {
			fetched = await access.perRequest(source, keys, policy);
		} catch (error) {
			withhold(null, `fetch failed: ${messageOf(error)}`);
			return result;
		}
		result.values = fetched;
		for (const key of keys) if (!fetched.has(key)) result.withheld.push({ source, key, reason: 'no data' });
		result.versions.push(`${source}:${shortHash(JSON.stringify(keys.map((key) => [key, fetched.get(key) ?? null])))}`);
		return result;
	}
	const pushed = policy.mode === 'pushed';
	result.kind = pushed ? 'pushed' : 'scheduled';
	const read = (key: string): Promise<Snapshot | undefined> => (pushed ? access.pushed(source, key, policy) : access.scheduled(source, key));
	const loaded = await Promise.all(
		keys.map(async (key) => {
			try {
				return { snapshot: await read(key), error: undefined };
			} catch (error) {
				return { snapshot: undefined, error: error ?? new Error('unknown error') };
			}
		})
	);
	const values = new Map<string, unknown>();
	keys.forEach((key, index) => {
		const { snapshot, error } = loaded[index];
		if (error !== undefined) return withhold(key, `load failed: ${messageOf(error)}`);
		if (!snapshot || snapshot.data === null || snapshot.data === undefined) return withhold(key, 'no data');
		// Judged when the read returns: a slow read must not let data past its limit through.
		if (clock() > snapshot.expiresAt + policy.staleSeconds * 1000) return withhold(key, `more than ${policy.staleSeconds}s past its refresh`);
		values.set(key, snapshot.data);
		result.versions.push(`${source}:${key}:${snapshot.version}`);
	});
	result.values = values;
	return result;
}

// A page's kind is its most dynamic source; fully cached and per-request pages are reported separately. Values that
// can't be loaded, or are more than staleSeconds past their due refresh, are withheld rather than served stale: their
// slots get no data, and the page is still served. A failing source withholds only its own values.
export async function resolvePageData(
	template: PageTemplate,
	access: SourceAccess,
	now: number | (() => number),
	request: ParamValues = {},
	params: RequestParams = NO_PARAMS
): Promise<PageData> {
	const clock = typeof now === 'function' ? now : () => now;
	const slotKeys = template.slots.map((slot) => params.resolveKey(slot, request));
	const versions: string[] = [];
	const values = new Map<string, Map<string, unknown>>();
	const withheld: Withheld[] = [];
	let kind: PageKind = 'static';
	const reads = new Set(template.slots.flatMap((slot) => slot.reads ?? []));
	for (const name of [...reads].sort()) versions.push(`param:${params.version(name, request)}`);

	const results = await Promise.all(
		[...keysBySource(template.slots, slotKeys)].map(([source, keys]) => resolveSource(source, keys, access, clock))
	);
	for (const result of results) {
		kind = moreDynamic(kind, result.kind);
		versions.push(...result.versions);
		withheld.push(...result.withheld);
		if (result.values) values.set(result.source, result.values);
	}
	return { kind, versions, values, slotKeys, request, withheld };
}

// Identifies a rendered body: the page, the stored copy of it and every value in it. Compressed copies are kept under it.
export const contentVersion = (url: string, fetchedAt: number, data: PageData): string =>
	shortHash([url, fetchedAt, ...data.versions].join('|'));

// Text a reader must never see: what scripts write for a missing or malformed field. Words are matched with tags read as
// spaces; "$" and "%" with tags removed, as in "<sup>$</sup><span>95</span>".
const WORD_PLACEHOLDER = /\bNaN\b|\bundefined\b|\bnull\b|Invalid Date/;
// A "$" or "%" with no number: "currently $.", "$ annual fee", "up to % APY" (sites write "3.50 % APY" too).
const SYMBOL_PLACEHOLDER = /\$(?=\s*(?:[\p{L};:!?)]|[.,](?!\d)|$))|\p{L}\s+%/u;
const ARIA_LABEL = /\baria-label="([^"]*)"/g;

const matchesAny = (text: string, patterns: readonly RegExp[]): boolean => patterns.some((pattern) => pattern.test(text));

const isPlaceholderText = (spaced: string, tight: string, extra: readonly RegExp[]): boolean =>
	WORD_PLACEHOLDER.test(spaced) || SYMBOL_PLACEHOLDER.test(tight) || matchesAny(spaced, extra);

// Script and style contents aren't text a reader sees; embedded data such as JSON-LD is the app's to check (isUnfilled).
const SCRIPT_OR_STYLE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

// extra: the app's own unfilled-placeholder patterns (a site's "!currentDate"), matched like the words above. They
// must not be global or sticky, whose lastIndex would carry between tests.
export function hasPlaceholder(html: string, extra: readonly RegExp[] = []): boolean {
	const markup = html.replace(SCRIPT_OR_STYLE, ' ');
	if (isPlaceholderText(markup.replace(/<[^>]*>/g, ' '), markup.replace(/<[^>]*>/g, ''), extra)) return true;
	for (const [, label] of markup.matchAll(ARIA_LABEL)) if (isPlaceholderText(label, label, extra)) return true;
	return false;
}

// Render sees only the request parameters its slot declared in reads.
const readsOf = (slot: SlotSpec, request: ParamValues): ParamValues =>
	slot.reads?.length ? Object.fromEntries(slot.reads.map((name) => [name, request[name] ?? null])) : {};

// The app's own check of a rendered slot: true when it still carries something written only for missing data, such as
// an embedded data block that doesn't parse. It adds to the core text checks; a check that throws counts as unfilled.
export type UnfilledCheck = (html: string, slot: SlotSpec) => boolean;

export interface RenderOptions {
	placeholders?: readonly RegExp[];
	isUnfilled?: UnfilledCheck;
	onPlaceholder?: (slot: SlotSpec) => void;
}

// Every binder renders a withheld form when it has no usable data; the origin's markup is kept only for a slot whose
// binder is no longer registered. A rendered slot that still carries a placeholder (a field its binder didn't
// validate) gets its withheld form instead, and onPlaceholder hears of it.
export function renderPage(template: PageTemplate, data: PageData, binders: ReadonlyMap<string, Binder>, options: RenderOptions = {}): string {
	const placeholders = options.placeholders ?? [];
	const unfilled = (html: string, slot: SlotSpec): boolean => {
		if (hasPlaceholder(html, placeholders)) return true;
		if (!options.isUnfilled) return false;
		try {
			return options.isUnfilled(html, slot);
		} catch {
			return true;
		}
	};
	return renderTemplate(template, (slot, index) => {
		const binder = binders.get(slot.binder);
		if (!binder) return slot.fallbackHtml;
		const key = data.slotKeys[index];
		const request = readsOf(slot, data.request);
		const html = binder.render(slot, data.values.get(slot.source)?.get(key), key, request) ?? slot.fallbackHtml;
		if (!unfilled(html, slot)) return html;
		options.onPlaceholder?.(slot);
		const withheld = binder.render(slot, undefined, key, request) ?? '';
		return unfilled(withheld, slot) ? '' : withheld;
	});
}
