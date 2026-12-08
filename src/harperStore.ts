import { Resource, tables, type RequestTarget } from 'harper';
import type { PolicyOverride } from './policy.ts';
import type { ShellRuntime } from './runtime.ts';
import { loadPageShell, loadSnapshot, pageServesStale, snapshotServesStale, type SourceContext } from './sources.ts';
import type { CacheEntry } from './schedule.ts';
import type { PageRow, PageShell, PushedRecord, ShellStore, SnapshotRow, SourceSnapshot } from './store.ts';

// Harper's runtime takes a plain query object here; its types name only RequestTarget. A scan must never start a source
// fetch: includeExpired passes expired rows as they are, and ensureLoaded: false passes invalidated and evicted ones.
const scan = (...select: string[]): RequestTarget => ({ select, includeExpired: true, ensureLoaded: false }) as unknown as RequestTarget;

// Each call passes its own context, so it runs in its own transaction: inside a request's transaction, an invalidation
// staged before the refetch makes Harper discard the refetched record.
const ownTransaction = (): object => ({});

const invalidatePage = async (url: string): Promise<void> => {
	await (tables.PageShell.invalidate as (id: string, context: object) => Promise<void>)(url, ownTransaction());
};

export const harperStore: ShellStore = {
	async cachedPage(url) {
		return (await tables.PageShell.get(url, { onlyIfCached: true })) as PageShell | undefined;
	},
	async page(url) {
		return (await tables.PageShell.get(url)) as PageShell;
	},
	async refreshPage(url) {
		await invalidatePage(url);
		return (await tables.PageShell.get(url, ownTransaction())) as PageShell;
	},
	refetchPage: (url) => tables.PageShell.get(url, { noCache: true }),
	invalidatePage,
	async snapshot(id) {
		return (await tables.SourceSnapshot.get(id, { staleIfError: true })) as SourceSnapshot | undefined;
	},
	refreshSnapshot: (id) => tables.SourceSnapshot.get(id, { noCache: true }),
	async *snapshotRows() {
		for await (const row of tables.SourceSnapshot.search(scan('id', 'expiresAt', 'fetchedAt'))) yield row as SnapshotRow;
	},
	async *pageRows() {
		for await (const row of tables.PageShell.search(scan('url', 'status', 'fetchedAt'))) if (typeof row.url === 'string') yield row as PageRow;
	},
	async policyOverride(source) {
		return (await tables.SourcePolicy.get(source)) as PolicyOverride | undefined;
	},
	async pushedRecord(id) {
		return (await tables.PushedRecord.get(id)) as PushedRecord | undefined;
	},
	async putPushed(record) {
		await (tables.PushedRecord.put as (id: string, record: object, context: object) => Promise<void>)(record.id, record, ownTransaction());
	},
};

// The tables' sources, reading the worker's runtime when Harper calls them.
export function registerSources(runtime: () => ShellRuntime): void {
	// @ts-expect-error Harper types a source's static get like Resource's own, which carries reliesOnPrototype.
	class PageShellSource extends Resource {
		static allowStaleWhileRevalidate(entry: CacheEntry | undefined): boolean {
			return pageServesStale(entry);
		}

		static get(url: string, context: SourceContext): Promise<PageShell> {
			return loadPageShell(runtime(), url, context);
		}
	}

	// @ts-expect-error As above.
	class SourceSnapshotSource extends Resource {
		static allowStaleWhileRevalidate(entry: CacheEntry | undefined, id: string): boolean {
			return snapshotServesStale(runtime(), entry, id);
		}

		static get(id: string, context: SourceContext): Promise<SourceSnapshot> {
			return loadSnapshot(runtime(), id, context);
		}
	}

	tables.PageShell.sourcedFrom(PageShellSource, undefined);
	tables.SourceSnapshot.sourcedFrom(SourceSnapshotSource, undefined);
}
