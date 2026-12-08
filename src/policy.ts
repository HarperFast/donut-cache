import type { SourceDefinition } from './app.ts';
import { SOURCE_MODES, type SourceMode, type SourcePolicy } from './pageData.ts';
import { isClockTime } from './schedule.ts';
import type { ShellSettings } from './settings.ts';

// A SourcePolicy row, as an operator wrote it; every field is optional and checked before use.
export interface PolicyOverride {
	mode?: unknown;
	ttlSeconds?: unknown;
	refreshAt?: unknown;
	retryUnchanged?: unknown;
	staleSeconds?: unknown;
}

export type PolicySettings = Pick<ShellSettings, 'sourcePolicies' | 'sourceStaleSeconds' | 'timeZone'>;

const OFF: Omit<SourcePolicy, 'timeZone' | 'staleSeconds'> = { mode: 'off', ttlSeconds: 0, refreshAt: null, retryUnchanged: false };

const isSeconds = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

const FETCH_MODES: ReadonlySet<SourceMode> = new Set(['scheduled', 'perRequest']);

// Why a source can't run under a policy, or null. A scheduled policy that names neither interval nor time would refetch
// on every request; a pushed one with no ttlSeconds would drop every value pushed without a validUntil.
function policyProblem(policy: SourcePolicy, fetches: boolean): string | null {
	if (FETCH_MODES.has(policy.mode) && !fetches) return `${policy.mode} needs a fetch, and the source has none`;
	if (policy.mode === 'scheduled' && policy.ttlSeconds < 1 && !isClockTime(policy.refreshAt)) return 'scheduled needs ttlSeconds or refreshAt';
	if (policy.mode === 'pushed' && policy.ttlSeconds < 1) return 'pushed needs ttlSeconds, how long a value pushed without validUntil stays good';
	return null;
}

const fetches = (definition: SourceDefinition | undefined): boolean => typeof definition?.fetch === 'function';

// The source's own default, with config's sources.policies.<id> on top. An unknown source is off.
export function basePolicy(source: string, definition: SourceDefinition | undefined, settings: PolicySettings): SourcePolicy {
	return {
		...OFF,
		staleSeconds: settings.sourceStaleSeconds,
		timeZone: settings.timeZone,
		...(definition?.defaultPolicy ?? {}),
		...(definition ? (settings.sourcePolicies.get(source) ?? {}) : {}),
	};
}

export class InvalidPolicyError extends Error {
	statusCode = 500;
	constructor(message: string) {
		super(message);
		this.name = 'InvalidPolicyError';
	}
}

export function checkBasePolicies(sources: Iterable<SourceDefinition>, settings: PolicySettings): void {
	for (const definition of sources) {
		const problem = policyProblem(basePolicy(definition.id, definition, settings), fetches(definition));
		if (problem) throw new InvalidPolicyError(`@harperfast/donut-cache: source '${definition.id}': ${problem}`);
	}
}

// null clears the daily time on purpose; a malformed time keeps the base rather than turning the source into one
// that refetches on every request.
function refreshAtOf(source: string, value: unknown, fallback: string | null, warn: (message: string) => void): string | null {
	if (value === undefined || value === null) return value === null ? null : fallback;
	if (isClockTime(value)) return value;
	warn(`Ignoring SourcePolicy ${source} refreshAt '${String(value)}': not HH:MM`);
	return fallback;
}

// A SourcePolicy row overrides the fields it sets, so refresh times and modes change without a restart. A row that would
// leave the source unable to run is ignored whole.
export function applyOverride(
	source: string,
	base: SourcePolicy,
	override: PolicyOverride | undefined,
	warn: (message: string) => void,
	canFetch = true
): SourcePolicy {
	if (!override) return base;
	if (override.mode !== undefined && override.mode !== null && !SOURCE_MODES.has(override.mode as SourceMode)) {
		warn(`Ignoring SourcePolicy ${source}: unknown mode '${String(override.mode)}'`);
		return base;
	}
	const policy: SourcePolicy = {
		mode: (override.mode as SourceMode | undefined) ?? base.mode,
		ttlSeconds: isSeconds(override.ttlSeconds) ? override.ttlSeconds : base.ttlSeconds,
		refreshAt: refreshAtOf(source, override.refreshAt, base.refreshAt, warn),
		retryUnchanged: typeof override.retryUnchanged === 'boolean' ? override.retryUnchanged : base.retryUnchanged,
		staleSeconds: isSeconds(override.staleSeconds) ? override.staleSeconds : base.staleSeconds,
		timeZone: base.timeZone,
	};
	const problem = policyProblem(policy, canFetch);
	if (problem) {
		warn(`Ignoring SourcePolicy ${source}: ${problem}`);
		return base;
	}
	return policy;
}

export interface PolicyDeps {
	sources: ReadonlyMap<string, SourceDefinition>;
	settings(): PolicySettings;
	override(source: string): Promise<PolicyOverride | undefined>;
	warn(message: string): void;
}

// Resolves each source's policy per request and remembers the last one, for Harper's synchronous
// stale-while-revalidate hook.
export class PolicyResolver {
	#deps: PolicyDeps;
	#last = new Map<string, SourcePolicy>();

	constructor(deps: PolicyDeps) {
		this.#deps = deps;
	}

	async policyOf(source: string): Promise<SourcePolicy> {
		const definition = this.#deps.sources.get(source);
		const base = basePolicy(source, definition, this.#deps.settings());
		const policy = applyOverride(source, base, await this.#deps.override(source), this.#deps.warn, fetches(definition));
		this.#last.set(source, policy);
		return policy;
	}

	lastStaleSeconds(source: string): number {
		return (this.#last.get(source) ?? basePolicy(source, this.#deps.sources.get(source), this.#deps.settings())).staleSeconds;
	}
}
