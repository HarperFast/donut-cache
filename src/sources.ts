import { shortHash } from './hash.ts';
import { fetchOrigin, OriginError, type OriginResponse } from './origin.ts';
import { pageExpiry } from './pageGroups.ts';
import type { SourcePolicy } from './pageData.ts';
import { originUrlOf } from './request.ts';
import type { ShellRuntime } from './runtime.ts';
import { expiryOf, isServableEntry, servesStale, type CacheEntry } from './schedule.ts';
import { parseSnapshotId } from './snapshotId.ts';
import type { PageShell, SourceSnapshot } from './store.ts';
import { buildTemplate } from './template.ts';

// The context Harper passes a caching table's source.
export interface SourceContext {
	noCacheStore?: boolean;
	expiresAt?: number;
	lastModified?: number;
	replacingRecord?: unknown;
}

// A stored page is served while its scheduled refetch runs, so the backstop never makes a request wait on the origin. A
// page known to have changed (purge) is invalidated, and an invalidated record is never served.
export const pageServesStale = (entry: CacheEntry | undefined): boolean => isServableEntry(entry) && typeof entry?.expiresAt === 'number';

// The origin's status after retries, else 'timeout' or 'error' when it never answered.
const originOutcomeOf = (error: unknown): string => {
	if (!(error instanceof OriginError)) return 'error';
	if (error.originStatus) return String(error.originStatus);
	return error.statusCode === 504 ? 'timeout' : 'error';
};

// Pages (200), permanent redirects and pages the origin says are gone are stored; anything else passes through with
// noCacheStore, so a transient origin failure is never cached.
export async function loadPageShell(runtime: ShellRuntime, url: string, context: SourceContext): Promise<PageShell> {
	const { settings, app } = runtime;
	if (originUrlOf(url, settings) === null) throw new OriginError(`Not a page Harper serves: ${url}`, 400);
	const startedAt = performance.now();
	let origin: OriginResponse;
	try {
		origin = await fetchOrigin(url, settings, runtime.fetchImpl);
	} catch (error) {
		runtime.analytics(performance.now() - startedAt, 'donut-origin', runtime.pageLabel(url), originOutcomeOf(error));
		throw error;
	}
	runtime.analytics(origin.fetchMs, 'donut-origin', runtime.pageLabel(url), String(origin.status));
	const fetchedAt = Date.now();
	const isHtml = origin.contentType?.toLowerCase().includes('text/html') ?? false;
	const pageExpiresAt = (): number => pageExpiry(url, fetchedAt, origin.cacheControl, settings);
	const stored = (status: number, location: string | null, expiresAt: number): PageShell => {
		context.expiresAt = expiresAt;
		return { url, status, location, template: null, sources: [], fetchedAt, fetchMs: origin.fetchMs, builtWith: app.buildId };
	};
	// A permanent redirect is stored like a page, so clients following it don't each cost an origin fetch.
	if ((origin.status === 301 || origin.status === 308) && origin.location) return stored(origin.status, origin.location, pageExpiresAt());
	// A page the origin says is gone replaces the stored copy, which would otherwise go on being served while every
	// request retried the origin.
	const notFound = origin.status === 200 && isHtml && app.isNotFound(origin.body, url);
	if (origin.status === 404 || origin.status === 410 || notFound) return stored(notFound ? 404 : origin.status, null, fetchedAt + settings.notFoundRefreshSeconds * 1000);
	if (origin.status !== 200 || !isHtml) {
		context.noCacheStore = true;
		return {
			url,
			status: origin.status === 200 ? 502 : origin.status,
			location: origin.location,
			template: null,
			sources: [],
			fetchedAt,
			fetchMs: origin.fetchMs,
			builtWith: null,
		};
	}
	const template = buildTemplate(origin.body, url, app.binderList, app.strip);
	context.expiresAt = pageExpiresAt();
	return { url, status: 200, location: null, template, sources: template.sources, fetchedAt, fetchMs: origin.fetchMs, builtWith: app.buildId };
}

// Harper calls this synchronously for an expired record: serving it while the refresh runs means no request waits
// on a source, but only within the source's stale window.
export function snapshotServesStale(runtime: ShellRuntime, entry: CacheEntry | undefined, id: string): boolean {
	const parsed = parseSnapshotId(id);
	return parsed !== null && isServableEntry(entry) && servesStale(entry?.expiresAt, Date.now(), runtime.policies.lastStaleSeconds(parsed.source));
}

// Only a scheduled source is stored; a purge or scan never fetches for a source that is off or fetched per request.
export async function loadSnapshot(runtime: ShellRuntime, id: string, context: SourceContext): Promise<SourceSnapshot> {
	const parsed = parseSnapshotId(id);
	if (!parsed) throw new OriginError(`Not a source snapshot id: ${id}`, 400);
	const { source, key } = parsed;
	const definition = runtime.app.sources.get(source);
	if (!definition) throw new OriginError(`Unknown source ${source}`, 404);
	const policy = await runtime.policies.policyOf(source);
	if (policy.mode !== 'scheduled' || !definition.fetch) throw new OriginError(`Source ${source} is ${policy.mode}, not stored`, 409);
	const data = (await definition.fetch([key], { ...runtime.http(false), now: Date.now(), policy })).get(key);
	if (data === undefined) throw new OriginError(`${source} returned no data for ${key}`, 502);
	const fetchedAt = Date.now();
	const version = shortHash(JSON.stringify(data));
	const previous = (context.replacingRecord as SourceSnapshot | undefined)?.version;
	const unchanged = previous === version || definition.isCurrent?.(data, fetchedAt, policy) === false;
	const expiresAt = expiryOf(policy, fetchedAt, unchanged, { retrySeconds: runtime.settings.sourceRetrySeconds, retryWindowSeconds: runtime.settings.sourceRetryWindowSeconds });
	context.expiresAt = expiresAt;
	// Harper replicates a refreshed cache row only when it is newer than the stored one.
	if (previous !== version) context.lastModified = fetchedAt;
	return { id, source, key, data, fetchedAt, version, expiresAt };
}

// Concurrent requests for the same keys share one origin call; nothing is kept once it settles.
export function fetchShared(runtime: ShellRuntime, source: string, keys: string[], policy: SourcePolicy): Promise<Map<string, unknown>> {
	const id = `${source}|${keys.join(',')}`;
	let pending = runtime.inFlight.get(id);
	if (!pending) {
		const definition = runtime.app.sources.get(source);
		if (!definition?.fetch) return Promise.reject(new Error(definition ? `Source ${source} has no fetch` : `Unknown source ${source}`));
		pending = definition.fetch(keys, { ...runtime.http(true), now: Date.now(), policy }).finally(() => runtime.inFlight.delete(id));
		runtime.inFlight.set(id, pending);
	}
	return pending;
}
