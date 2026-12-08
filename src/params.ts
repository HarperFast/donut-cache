// Query parameters the site's scripts read to choose values (a ZIP code, a region, a promo code). The origin's HTML
// ignores them, so they never reach the page fetch or its cache key: they only select slot data.
export interface RequestParam {
	// Named in slot keys as {name} (e.g. "cd:{zipcode}"), and in a slot's default_<name> param.
	name: string;
	// The value the site's scripts would use, or null when the request has none they would accept. It is part of a
	// snapshot id and a source fetch, so accept only what the site accepts.
	read(query: URLSearchParams): string | null;
	// Used in a slot key when the request has no value and the slot's page carries no default_<name>. Applied per
	// request, so changing it rebuilds no page.
	default?: string;
	// What a slot that reads this parameter while rendering (FoundSlot.reads) can tell apart: the content version
	// carries this rather than the value. A promo slot that only knows whether a promo is present returns
	// value ? 'yes' : 'no', so every promo URL shares one rendered copy. Default: the value itself.
	version?(value: string | null): string;
}

export type ParamValues = Readonly<Record<string, string | null>>;

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const KEY_PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
const MAX_VALUE_LENGTH = 256;
// A value becomes part of a snapshot id, a source request and a log line; braces would read as a placeholder.
const UNSAFE_VALUE = /[\u0000-\u001f\u007f{}]/;

export class InvalidRequestParamError extends Error {
	statusCode = 500;
	constructor(message: string) {
		super(message);
		this.name = 'InvalidRequestParamError';
	}
}

export interface KeyedSlot {
	key: string;
	params: Record<string, string | number | boolean>;
}

export class RequestParams {
	#byName = new Map<string, RequestParam>();

	constructor(params: readonly RequestParam[] = []) {
		for (const param of params) {
			if (!NAME.test(param.name)) throw new InvalidRequestParamError(`Request parameter name '${param.name}' must match ${NAME}`);
			if (this.#byName.has(param.name)) throw new InvalidRequestParamError(`Request parameter '${param.name}' is declared twice`);
			if (typeof param.read !== 'function') throw new InvalidRequestParamError(`Request parameter '${param.name}' has no read function`);
			this.#byName.set(param.name, param);
		}
	}

	get names(): string[] {
		return [...this.#byName.keys()];
	}

	has(name: string): boolean {
		return this.#byName.has(name);
	}

	// A value the app's read returns that is unsafe or oversized counts as absent.
	read(search: string): ParamValues {
		const values: Record<string, string | null> = {};
		if (this.#byName.size === 0) return values;
		const query = new URLSearchParams(search);
		for (const [name, param] of this.#byName) {
			const value = param.read(query);
			values[name] = typeof value === 'string' && value.length <= MAX_VALUE_LENGTH && !UNSAFE_VALUE.test(value) ? value : null;
		}
		return values;
	}

	// {name} in a slot key takes the request's value, else the page's own default_<name>, else the declared default.
	// A placeholder that names no declared parameter is left as it is.
	resolveKey(slot: KeyedSlot, values: ParamValues): string {
		if (!slot.key.includes('{')) return slot.key;
		return slot.key.replace(KEY_PLACEHOLDER, (placeholder, name: string) => {
			const param = this.#byName.get(name);
			if (!param) return placeholder;
			const pageDefault = slot.params[`default_${name}`];
			return values[name] ?? (typeof pageDefault === 'string' ? pageDefault : (param.default ?? ''));
		});
	}

	// The part of the content version for a parameter a slot reads while rendering.
	version(name: string, values: ParamValues): string {
		const param = this.#byName.get(name);
		const value = values[name] ?? null;
		if (!param) return `${name}:undeclared`;
		return `${name}:${param.version ? param.version(value) : JSON.stringify(value)}`;
	}
}
