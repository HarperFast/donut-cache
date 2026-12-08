import { sourceAccess } from './access.ts';
import { activeRuntime } from './active.ts';
import { shortHash } from './hash.ts';
import { fillPage, readPage } from './page.ts';
import { resolveSource, type Withheld } from './pageData.ts';
import type { ParamValues } from './params.ts';
import { push, type PushRecord, type PushResult } from './push.ts';
import { originUrlOf } from './request.ts';
import type { ShellRuntime } from './runtime.ts';

export interface SourceValues {
	// The keys with a usable value. A local or off source has none.
	values: Map<string, unknown>;
	withheld: Withheld[];
	// Change whenever a value does.
	versions: string[];
}

export interface StatePage {
	// 200 for a page; a stored redirect, 404 or 410; or what the origin answered when there was nothing to store.
	status: number;
	location: string | null;
	// The page filled as it is served; null unless status is 200.
	html: string | null;
	withheld: Withheld[];
	// Changes whenever the page or any value in it does.
	version: string;
}

// The plugin's pages and values, under the same rules as served pages: a value is withheld rather than served past its
// source's limits, and every read goes through the source's current policy.
export interface ShellState {
	values(source: string, keys: readonly string[]): Promise<SourceValues>;
	// request: the request parameters the page's slots resolve their keys from; unset ones take their defaults.
	page(url: string, request?: ParamValues): Promise<StatePage>;
	push(source: string, records: readonly PushRecord[]): Promise<PushResult>;
}

export class StateError extends Error {
	statusCode: number;
	constructor(message: string, statusCode: number) {
		super(message);
		this.name = 'StateError';
		this.statusCode = statusCode;
	}
}

export function createShellState(runtime: ShellRuntime): ShellState {
	return {
		async values(source, keys) {
			if (!runtime.app.sources.has(source)) throw new StateError(`Unknown source ${source}`, 404);
			const result = await resolveSource(source, [...new Set(keys)].sort(), sourceAccess(runtime), Date.now);
			return { values: result.values ?? new Map(), withheld: result.withheld, versions: result.versions };
		},
		async page(url, request = {}) {
			const originUrl = originUrlOf(url, runtime.settings);
			if (!originUrl) throw new StateError(`Not a page Harper serves: ${url}`, 400);
			const shell = await readPage(runtime, originUrl);
			if (shell.status !== 200 || !shell.template) {
				const version = shortHash([originUrl, shell.status, shell.location ?? '', shell.fetchedAt].join('|'));
				return { status: shell.status, location: shell.location, html: null, withheld: [], version };
			}
			const filled = await fillPage(runtime, originUrl, shell, shell.template, request);
			return { status: 200, location: null, html: filled.render(), withheld: filled.data.withheld, version: filled.version };
		},
		push: (source, records) => push(runtime, { source, records }),
	};
}

// The running plugin's state, for the app's own resources and jobs: a feed subscriber that pushes, an endpoint of its
// own. Throws until the plugin has started on this worker.
export function shellState(): ShellState {
	const runtime = activeRuntime();
	if (!runtime) throw new StateError('@harperfast/donut-cache is not running on this worker; see the log for why', 503);
	return createShellState(runtime);
}
