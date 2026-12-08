import type { PolicyOverride } from './policy.ts';
import type { PageTemplate } from './template.ts';

export interface PageShell {
	url: string;
	status: number;
	location: string | null;
	template: PageTemplate | null;
	sources: string[];
	fetchedAt: number;
	fetchMs: number;
	builtWith: string | null;
}

export interface SourceSnapshot {
	id: string;
	source: string;
	key: string;
	data: unknown;
	fetchedAt: number;
	version: string;
	expiresAt: number;
}

// A value a feed pushed: never fetched by the plugin.
export interface PushedRecord {
	id: string;
	source: string;
	key: string;
	data: unknown;
	version: string;
	// When the feed observed the value; an older observation never replaces a newer one.
	observedAt: number;
	// When the value stops being good, if the feed says; else observedAt plus the source's ttlSeconds.
	validUntil: number | null;
}

export interface PageRow {
	url: string;
	status?: number;
	fetchedAt?: number;
}

export interface SnapshotRow {
	id: string;
	expiresAt?: number;
	fetchedAt?: number;
}

// What the engine needs from storage. HarperStore backs it with the PageShell, SourceSnapshot and SourcePolicy tables;
// none of its reads takes the client's request, so a client's own Cache-Control: no-cache never forces an origin fetch.
export interface ShellStore {
	// The stored page, never a fetch: an expired copy is returned as it is, without starting a refetch.
	cachedPage(url: string): Promise<PageShell | undefined>;
	// The stored page, fetched on a miss; an expired copy is served while it refetches in the background.
	page(url: string): Promise<PageShell>;
	// For a page known to have changed: the old copy stops being served, and the new one is fetched now.
	refreshPage(url: string): Promise<PageShell>;
	// For a page due by its schedule: refetched now, while the stored copy goes on being served until it is replaced.
	refetchPage(url: string): Promise<unknown>;
	invalidatePage(url: string): Promise<void>;
	// The stored snapshot, fetched on a miss; the last good one stands in while a refresh fails.
	snapshot(id: string): Promise<SourceSnapshot | undefined>;
	refreshSnapshot(id: string): Promise<unknown>;
	// Every stored row, expired, invalidated and evicted ones included; listing never starts a fetch.
	snapshotRows(): AsyncIterable<SnapshotRow>;
	// Every stored page, redirects and not-found pages included; listing never starts a fetch.
	pageRows(): AsyncIterable<PageRow>;
	policyOverride(source: string): Promise<PolicyOverride | undefined>;
	pushedRecord(id: string): Promise<PushedRecord | undefined>;
	putPushed(record: PushedRecord): Promise<void>;
}
