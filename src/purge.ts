import { groupOf } from './pageGroups.ts';
import { originUrlOf } from './request.ts';
import type { ShellRuntime } from './runtime.ts';
import { snapshotId } from './snapshotId.ts';

export interface PurgeRequest {
	url?: unknown;
	group?: unknown;
	prefix?: unknown;
	source?: unknown;
	key?: unknown;
	all?: unknown;
}

export interface PurgeResult {
	pages: number;
	snapshots: number;
}

export class PurgeError extends Error {
	statusCode: number;
	constructor(message: string, statusCode: number) {
		super(message);
		this.name = 'PurgeError';
		this.statusCode = statusCode;
	}
}

const USAGE =
	'Send { "url": "<origin URL>" }, { "group": "<page group>" }, { "prefix": "<origin URL prefix>" }, { "source": "<source id>" }, ' +
	'{ "source": "<source id>", "key": "<key>" } or { "all": true }';

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

// Snapshots are few (one row per source key), so a purge refetches them at once and no request waits; the count is of
// rows actually refetched.
async function refreshSnapshots(runtime: ShellRuntime, matches: (id: string) => boolean): Promise<number> {
	const ids: string[] = [];
	for await (const row of runtime.store.snapshotRows()) if (matches(row.id)) ids.push(row.id);
	const results = await Promise.allSettled(ids.map((id) => runtime.store.refreshSnapshot(id)));
	return results.filter((result) => result.status === 'fulfilled').length;
}

// Many pages are left to their next request rather than refetched from the origin at once.
async function invalidatePages(runtime: ShellRuntime, matches: (url: string) => boolean): Promise<number> {
	const urls: string[] = [];
	for await (const row of runtime.store.pageRows()) if (matches(row.url)) urls.push(row.url);
	for (const url of urls) await runtime.store.invalidatePage(url);
	return urls.length;
}

// A purged page is known to have changed: it stops being served. One page is refetched now; a group, a prefix or
// everything is left to each page's next request.
export async function purge(runtime: ShellRuntime, request: PurgeRequest): Promise<PurgeResult> {
	const { settings, app } = runtime;
	const url = text(request?.url);
	if (url) {
		const originUrl = originUrlOf(url, settings);
		if (!originUrl) throw new PurgeError(`url must be an https URL on ${[...settings.originHosts].join(', ')}`, 400);
		await runtime.store.refreshPage(originUrl);
		return { pages: 1, snapshots: 0 };
	}
	const groupName = text(request?.group);
	if (groupName) {
		const group = settings.pageGroups.find((candidate) => candidate.name === groupName);
		if (!group) throw new PurgeError(`Unknown page group ${groupName}`, 404);
		return { pages: await invalidatePages(runtime, (pageUrl) => groupOf(pageUrl, settings.pageGroups) === group), snapshots: 0 };
	}
	const prefix = text(request?.prefix);
	if (prefix) {
		const originPrefix = originUrlOf(prefix, settings);
		if (!originPrefix) throw new PurgeError(`prefix must be an https URL on ${[...settings.originHosts].join(', ')}`, 400);
		return { pages: await invalidatePages(runtime, (pageUrl) => pageUrl.startsWith(originPrefix)), snapshots: 0 };
	}
	const source = text(request?.source);
	if (source) {
		if (!app.sources.has(source)) throw new PurgeError(`Unknown source ${source}`, 404);
		const key = text(request?.key);
		if (key) {
			const id = snapshotId(source, key);
			return { pages: 0, snapshots: await refreshSnapshots(runtime, (candidate) => candidate === id) };
		}
		return { pages: 0, snapshots: await refreshSnapshots(runtime, (id) => id.startsWith(`${source}:`)) };
	}
	if (request?.all === true) {
		return { pages: await invalidatePages(runtime, () => true), snapshots: await refreshSnapshots(runtime, () => true) };
	}
	throw new PurgeError(USAGE, 400);
}
