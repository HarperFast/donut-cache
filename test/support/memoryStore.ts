import type { PolicyOverride } from '../../src/policy.ts';
import type { ShellRuntime } from '../../src/runtime.ts';
import { loadPageShell, loadSnapshot, type SourceContext } from '../../src/sources.ts';
import type { PageRow, PageShell, PushedRecord, ShellStore, SnapshotRow, SourceSnapshot } from '../../src/store.ts';

interface PageEntry {
	value: PageShell;
	expiresAt?: number;
	invalidated: boolean;
}

// Stands in for Harper's caching tables: a miss or an expired record calls the source, noCacheStore results are not
// kept, and a failed snapshot refresh returns the last good row (staleIfError).
export class MemoryStore implements ShellStore {
	readonly pages = new Map<string, PageEntry>();
	readonly snapshots = new Map<string, SourceSnapshot>();
	readonly overrides = new Map<string, PolicyOverride>();
	readonly pushed = new Map<string, PushedRecord>();
	runtime!: ShellRuntime;

	async cachedPage(url: string): Promise<PageShell | undefined> {
		const entry = this.pages.get(url);
		return entry && !entry.invalidated ? entry.value : undefined;
	}

	async page(url: string): Promise<PageShell> {
		const entry = this.pages.get(url);
		if (entry && !entry.invalidated && (entry.expiresAt === undefined || entry.expiresAt > Date.now())) return entry.value;
		return this.#fetchPage(url);
	}

	async #fetchPage(url: string): Promise<PageShell> {
		const context: SourceContext = {};
		const value = await loadPageShell(this.runtime, url, context);
		if (!context.noCacheStore) this.pages.set(url, { value, expiresAt: context.expiresAt, invalidated: false });
		return value;
	}

	async refreshPage(url: string): Promise<PageShell> {
		await this.invalidatePage(url);
		return this.#fetchPage(url);
	}

	async refetchPage(url: string): Promise<PageShell> {
		return this.#fetchPage(url);
	}

	async invalidatePage(url: string): Promise<void> {
		const entry = this.pages.get(url);
		if (entry) entry.invalidated = true;
	}

	async snapshot(id: string): Promise<SourceSnapshot | undefined> {
		const stored = this.snapshots.get(id);
		if (stored && stored.expiresAt > Date.now()) return stored;
		try {
			return await this.refreshSnapshot(id);
		} catch (error) {
			if (stored) return stored;
			throw error;
		}
	}

	async refreshSnapshot(id: string): Promise<SourceSnapshot> {
		const value = await loadSnapshot(this.runtime, id, { replacingRecord: this.snapshots.get(id) });
		this.snapshots.set(id, value);
		return value;
	}

	async *snapshotRows(): AsyncGenerator<SnapshotRow> {
		for (const { id, expiresAt, fetchedAt } of this.snapshots.values()) yield { id, expiresAt, fetchedAt };
	}

	async *pageRows(): AsyncGenerator<PageRow> {
		for (const [url, { value }] of this.pages) yield { url, status: value.status, fetchedAt: value.fetchedAt };
	}

	async policyOverride(source: string): Promise<PolicyOverride | undefined> {
		return this.overrides.get(source);
	}

	async pushedRecord(id: string): Promise<PushedRecord | undefined> {
		return this.pushed.get(id);
	}

	async putPushed(record: PushedRecord): Promise<void> {
		this.pushed.set(record.id, record);
	}
}
