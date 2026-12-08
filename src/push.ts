import { shortHash } from './hash.ts';
import type { ShellRuntime } from './runtime.ts';
import { snapshotId } from './snapshotId.ts';
import type { PushedRecord } from './store.ts';

export interface PushRecord {
	key: string;
	// null withdraws the value: its slots get their withheld form until a value is pushed again.
	data: unknown;
	// When the feed observed the value, as epoch milliseconds or an ISO time; default now. An older observation never
	// replaces a newer one, so a feed may retry or deliver out of order.
	observedAt?: number | string;
	// When the value stops being good, if the feed knows; else observedAt plus the source's ttlSeconds.
	validUntil?: number | string | null;
}

export interface PushRequest {
	source?: unknown;
	records?: unknown;
}

export interface PushResult {
	stored: string[];
	skipped: { key: string; reason: string }[];
}

export class PushError extends Error {
	statusCode: number;
	constructor(message: string, statusCode: number) {
		super(message);
		this.name = 'PushError';
		this.statusCode = statusCode;
	}
}

const MAX_RECORDS = 1000;
const MAX_KEY_LENGTH = 512;
const MAX_DATA_BYTES = 1 << 20;
// A clock a little ahead is tolerated; further ahead, one bad timestamp would block every later push of its key.
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const USAGE = 'Send { "source": "<source id>", "records": [{ "key": "<key>", "data": <value>, "observedAt"?: <time>, "validUntil"?: <time> }] }';

interface CheckedRecord {
	key: string;
	data: unknown;
	observedAt: number;
	validUntil: number | null;
}

function timeOf(value: unknown, path: string): number {
	const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
	if (!Number.isFinite(time)) throw new PushError(`${path} must be epoch milliseconds or an ISO time`, 400);
	return time;
}

// Every record is checked before any is stored, so a malformed push stores nothing.
function checkRecords(records: unknown, now: number): CheckedRecord[] {
	if (!Array.isArray(records) || records.length === 0) throw new PushError(USAGE, 400);
	if (records.length > MAX_RECORDS) throw new PushError(`A push carries at most ${MAX_RECORDS} records`, 413);
	return records.map((record: unknown, index) => {
		const path = `records[${index}]`;
		if (typeof record !== 'object' || record === null) throw new PushError(`${path} must be an object`, 400);
		const { key, data, observedAt, validUntil } = record as Record<string, unknown>;
		if (typeof key !== 'string' || !key || key.length > MAX_KEY_LENGTH || /[\u0000-\u001f\u007f]/.test(key)) {
			throw new PushError(`${path}.key must be 1 to ${MAX_KEY_LENGTH} printable characters`, 400);
		}
		if (data === undefined) throw new PushError(`${path}.data is missing; null withdraws a value`, 400);
		let encoded: string | undefined;
		try {
			encoded = JSON.stringify(data);
		} catch (error) {
			throw new PushError(`${path}.data is not JSON: ${(error as Error).message}`, 400);
		}
		if (encoded === undefined) throw new PushError(`${path}.data is not JSON`, 400);
		if (Buffer.byteLength(encoded) > MAX_DATA_BYTES) throw new PushError(`${path}.data is over ${MAX_DATA_BYTES} bytes`, 413);
		const observed = observedAt === undefined ? now : timeOf(observedAt, `${path}.observedAt`);
		if (observed > now + MAX_CLOCK_SKEW_MS) throw new PushError(`${path}.observedAt is in the future`, 400);
		const until = validUntil === undefined || validUntil === null ? null : timeOf(validUntil, `${path}.validUntil`);
		if (until !== null && until <= observed) throw new PushError(`${path}.validUntil must be after observedAt`, 400);
		return { key, data, observedAt: observed, validUntil: until };
	});
}

// Stores a feed's values for a pushed source. An off source takes pushes too, so turning it back on serves current
// values; a source the plugin fetches does not. The newer-observation rule holds on the node that takes the push;
// across nodes, replication keeps the later write.
export async function push(runtime: ShellRuntime, request: PushRequest, now: number = Date.now()): Promise<PushResult> {
	const source = typeof request?.source === 'string' ? request.source : '';
	if (!source) throw new PushError(USAGE, 400);
	if (!runtime.app.sources.has(source)) throw new PushError(`Unknown source ${source}`, 404);
	const { mode } = await runtime.policies.policyOf(source);
	if (mode !== 'pushed' && mode !== 'off') throw new PushError(`Source ${source} is ${mode}; only a pushed source takes pushes`, 409);
	const records = checkRecords(request.records, now);
	const result: PushResult = { stored: [], skipped: [] };
	for (const { key, data, observedAt, validUntil } of records) {
		const id = snapshotId(source, key);
		const stored = await runtime.store.pushedRecord(id);
		if (stored && stored.observedAt > observedAt) {
			result.skipped.push({ key, reason: 'a newer observation is stored' });
			continue;
		}
		const record: PushedRecord = { id, source, key, data, version: shortHash(JSON.stringify(data)), observedAt, validUntil };
		await runtime.store.putPushed(record);
		result.stored.push(key);
	}
	return result;
}
