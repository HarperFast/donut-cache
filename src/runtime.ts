import type { ResolvedApp } from './app.ts';
import { metricLabel, PAGE_LABEL_LENGTH } from './client.ts';
import { CompressedBodyCache } from './compress.ts';
import { sourceHttp, type SourceHttp } from './origin.ts';
import { groupOf } from './pageGroups.ts';
import { PolicyResolver } from './policy.ts';
import type { ShellSettings } from './settings.ts';
import type { ShellStore } from './store.ts';

export interface ShellLogger {
	trace?(message: string): void;
	info?(message: string): void;
	warn?(message: string): void;
	error?(message: string): void;
}

// Harper's server.recordAnalytics: a value, a metric name and up to three dimensions.
export type Analytics = (value: number, metric: string, ...dimensions: string[]) => void;

export interface RuntimeDeps {
	app: ResolvedApp;
	settings: ShellSettings;
	store: ShellStore;
	logger?: ShellLogger;
	analytics?: Analytics;
	fetchImpl?: typeof fetch;
}

// Remembers recent ids up to a cap, oldest dropped first: what a page version has already logged.
export class RecentSet {
	#ids = new Set<string>();
	#cap: number;

	constructor(cap: number) {
		this.#cap = cap;
	}

	// True the first time an id is seen while it is remembered.
	add(id: string): boolean {
		if (this.#ids.has(id)) return false;
		if (this.#ids.size >= this.#cap) this.#ids.delete(this.#ids.values().next().value as string);
		this.#ids.add(id);
		return true;
	}
}

// Everything one worker's request handler, sources and jobs share. Settings may be replaced while running (config.yaml
// changes); the app is fixed for the worker's life.
export class ShellRuntime {
	readonly app: ResolvedApp;
	readonly store: ShellStore;
	readonly logger: ShellLogger;
	readonly analytics: Analytics;
	readonly fetchImpl: typeof fetch;
	readonly policies: PolicyResolver;
	readonly inFlight = new Map<string, Promise<Map<string, unknown>>>();
	readonly reportedVersions = new RecentSet(2000);
	readonly reportedPlaceholders = new RecentSet(2000);
	compressedBodies: CompressedBodyCache;
	#settings: ShellSettings;
	#scheduledHttp: SourceHttp;
	#liveHttp: SourceHttp;

	constructor(deps: RuntimeDeps) {
		this.app = deps.app;
		this.store = deps.store;
		this.logger = deps.logger ?? {};
		const record = deps.analytics;
		// Metrics are best-effort: a failing recorder must never fail a request or a page fill.
		this.analytics = record
			? (value, metric, ...dimensions) => {
					try {
						record(value, metric, ...dimensions);
					} catch (error) {
						try {
							this.logger.trace?.(`Recording ${metric} failed: ${error instanceof Error ? error.message : String(error)}`);
						} catch {}
					}
				}
			: () => {};
		this.fetchImpl = deps.fetchImpl ?? fetch;
		this.#settings = deps.settings;
		this.#scheduledHttp = sourceHttp(deps.settings, false, this.fetchImpl);
		this.#liveHttp = sourceHttp(deps.settings, true, this.fetchImpl);
		this.compressedBodies = new CompressedBodyCache(deps.settings.compressedBodyEntries);
		this.policies = new PolicyResolver({
			sources: this.app.sources,
			settings: () => this.#settings,
			override: (source) => this.store.policyOverride(source),
			warn: (message) => this.logger.warn?.(message),
		});
	}

	get settings(): ShellSettings {
		return this.#settings;
	}

	set settings(next: ShellSettings) {
		this.#settings = next;
		this.#scheduledHttp = sourceHttp(next, false, this.fetchImpl);
		this.#liveHttp = sourceHttp(next, true, this.fetchImpl);
		this.compressedBodies = new CompressedBodyCache(next.compressedBodyEntries);
	}

	http(live: boolean): SourceHttp {
		return live ? this.#liveHttp : this.#scheduledHttp;
	}

	pageLabel(url: string): string {
		try {
			return metricLabel(this.app.metricPage ? this.app.metricPage(url) : groupOf(url, this.#settings.pageGroups)?.name, 'other', PAGE_LABEL_LENGTH);
		} catch {
			return 'other';
		}
	}
}
