import type { SourcePolicy } from './pageData.ts';
import { groupOf, type PageGroup } from './pageGroups.ts';
import type { ShellRuntime } from './runtime.ts';
import { isClockTime, lastDailyTime } from './schedule.ts';
import { parseSnapshotId } from './snapshotId.ts';
import type { PageRow, SnapshotRow } from './store.ts';

export interface RefreshOutcome {
	refreshed: string[];
	failed: string[];
}

// A source with a known daily time is refreshed when due without waiting for a request, so no reader is served data
// known to be out of date. A row is due when it has expired, or when it was fetched before the policy's latest daily
// time (the time was moved after it was stored). Sources without one refresh when a request finds them expired. After an
// attempt, a key waits retryMs before the next, so an origin outage isn't hammered.
export async function refreshDueDailySnapshots(
	rows: AsyncIterable<SnapshotRow> | Iterable<SnapshotRow>,
	policyOf: (source: string) => Promise<SourcePolicy>,
	refresh: (id: string) => Promise<unknown>,
	lastAttempt: Map<string, number>,
	retryMs: number,
	now = Date.now()
): Promise<RefreshOutcome> {
	const due: string[] = [];
	for await (const row of rows) {
		const parsed = parseSnapshotId(row.id);
		if (!parsed || now - (lastAttempt.get(row.id) ?? 0) < retryMs) continue;
		const policy = await policyOf(parsed.source);
		if (policy.mode !== 'scheduled' || !isClockTime(policy.refreshAt)) continue;
		const expired = typeof row.expiresAt === 'number' && row.expiresAt <= now;
		const behindSchedule = typeof row.fetchedAt === 'number' && row.fetchedAt < lastDailyTime(now, policy.refreshAt, policy.timeZone);
		if (expired || behindSchedule) due.push(row.id);
	}
	for (const id of due) lastAttempt.set(id, now);
	const results = await Promise.allSettled(due.map(refresh));
	const outcome: RefreshOutcome = { refreshed: [], failed: [] };
	due.forEach((id, index) => (results[index].status === 'fulfilled' ? outcome.refreshed : outcome.failed).push(id));
	return outcome;
}

// Runs task for every item, at most concurrency at a time.
async function settleEach(items: string[], concurrency: number, task: (item: string) => Promise<unknown>): Promise<PromiseSettledResult<unknown>[]> {
	const results: PromiseSettledResult<unknown>[] = new Array(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const index = next++;
			try {
				results[index] = { status: 'fulfilled', value: await task(items[index]) };
			} catch (reason) {
				results[index] = { status: 'rejected', reason };
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
	return results;
}

// A page group with a daily time is refetched at that time, like a daily source: a stored page is due when it was
// fetched before the group's latest daily time. Only stored pages (200) are refetched, a few at a time, so a large group
// doesn't reach the origin at once; each keeps being served until its refetch replaces it.
export async function refreshDueDailyPages(
	rows: AsyncIterable<PageRow> | Iterable<PageRow>,
	groups: readonly PageGroup[],
	refetch: (url: string) => Promise<unknown>,
	lastAttempt: Map<string, number>,
	retryMs: number,
	concurrency: number,
	now = Date.now()
): Promise<RefreshOutcome> {
	const due: string[] = [];
	if (groups.some((group) => group.refreshAt)) {
		for await (const row of rows) {
			if (row.status !== 200 || typeof row.fetchedAt !== 'number' || now - (lastAttempt.get(row.url) ?? 0) < retryMs) continue;
			const group = groupOf(row.url, groups);
			if (group?.refreshAt && row.fetchedAt < lastDailyTime(now, group.refreshAt, group.timeZone)) due.push(row.url);
		}
	}
	for (const url of due) lastAttempt.set(url, now);
	const results = await settleEach(due, concurrency, refetch);
	const outcome: RefreshOutcome = { refreshed: [], failed: [] };
	due.forEach((url, index) => (results[index].status === 'fulfilled' ? outcome.refreshed : outcome.failed).push(url));
	return outcome;
}

// Runs job now and then again period ms after each run ends, so a slow run never overlaps the next. Returns a stop.
export function repeat(job: () => Promise<void>, firstDelayMs: number, periodMs: () => number, onError: (error: unknown) => void): () => void {
	let timer: NodeJS.Timeout | undefined;
	let stopped = false;
	const run = (): void => {
		void job()
			.catch(onError)
			.finally(() => {
				if (!stopped) timer = setTimeout(run, periodMs()).unref();
			});
	};
	timer = setTimeout(run, firstDelayMs).unref();
	return () => {
		stopped = true;
		clearTimeout(timer);
	};
}

// Started on each node's first worker. Harper's scheduler runs a job once per cluster, but a refreshed cache row is
// replicated only when it changed, so every node refreshes its own copy.
export function startDailyRefresh(runtime: ShellRuntime): () => void {
	const lastAttempt = new Map<string, number>();
	const lastPageAttempt = new Map<string, number>();
	const periodMs = (): number => runtime.settings.refreshCheckSeconds * 1000;
	return repeat(
		async () => {
			if (runtime.settings.backgroundRefresh === false) return;
			const { refreshed, failed } = await refreshDueDailySnapshots(
				runtime.store.snapshotRows(),
				(source) => runtime.policies.policyOf(source),
				(id) => runtime.store.refreshSnapshot(id),
				lastAttempt,
				runtime.settings.sourceRetrySeconds * 1000
			);
			if (refreshed.length > 0) runtime.logger.info?.(`Refreshed at their scheduled time: ${refreshed.join(', ')}`);
			if (failed.length > 0) runtime.logger.warn?.(`Scheduled source refresh failed: ${failed.join(', ')}`);
			const pages = await refreshDueDailyPages(
				runtime.store.pageRows(),
				runtime.settings.pageGroups,
				(url) => runtime.store.refetchPage(url),
				lastPageAttempt,
				runtime.settings.sourceRetrySeconds * 1000,
				runtime.settings.pageRefreshConcurrency
			);
			if (pages.refreshed.length > 0) runtime.logger.info?.(`Refetched ${pages.refreshed.length} page(s) at their group's scheduled time`);
			if (pages.failed.length > 0) runtime.logger.warn?.(`Scheduled page refetch failed: ${pages.failed.join(', ')}`);
		},
		periodMs(),
		periodMs,
		(error) => runtime.logger.warn?.(`Background refresh failed: ${(error as Error).message}`)
	);
}
