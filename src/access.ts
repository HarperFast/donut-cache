import type { SourceAccess } from './pageData.ts';
import type { ShellRuntime } from './runtime.ts';
import { snapshotId } from './snapshotId.ts';
import { fetchShared } from './sources.ts';

// How the engine reads each kind of source from the worker's store and sources.
export function sourceAccess(runtime: ShellRuntime): SourceAccess {
	return {
		policy: (source) => runtime.policies.policyOf(source),
		perRequest: (source, keys, policy) => fetchShared(runtime, source, keys, policy),
		async scheduled(source, key) {
			const snapshot = await runtime.store.snapshot(snapshotId(source, key));
			return snapshot && { data: snapshot.data, fetchedAt: snapshot.fetchedAt, version: snapshot.version, expiresAt: snapshot.expiresAt ?? snapshot.fetchedAt };
		},
		async pushed(source, key, policy) {
			const record = await runtime.store.pushedRecord(snapshotId(source, key));
			return (
				record && {
					data: record.data,
					fetchedAt: record.observedAt,
					version: record.version,
					expiresAt: record.validUntil ?? record.observedAt + policy.ttlSeconds * 1000,
				}
			);
		},
	};
}
