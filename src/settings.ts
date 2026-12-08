import { AI_AGENT_CATEGORIES, metricLabel, PAGE_LABEL_LENGTH, type ClientCategoryRule } from './client.ts';
import type { PageGroup } from './pageGroups.ts';
import { isClockTime, isTimeZone } from './schedule.ts';
import { SOURCE_MODES, type SourcePolicy } from './pageData.ts';

// A source policy's fields that config or a SourcePolicy row may set; the rest come from the source's own default.
export type PolicyPatch = Partial<SourcePolicy>;

export interface ShellSettings {
	appModule: string;
	appOptions: Record<string, unknown>;
	// Where the edge sends the requests this plugin serves, e.g. /bot.
	path: string;
	// host or host:port. Pages are fetched only from these.
	originHosts: Set<string>;
	// Further hosts sources may call. Harper's identity header goes to no host outside these two lists.
	sourceHosts: Set<string>;
	queryAllowlist: Set<string>;
	responseCacheControl: string;
	// Send a weak ETag (the content version) and answer a matching If-None-Match with 304.
	validators: boolean;
	edgeTokenHeader: string;
	edgeToken: string;
	forwardedHostHeader: string;
	// The header the edge names the client in, and the rules that sort clients into categories, for metrics only.
	clientNameHeader: string;
	clientCategories: readonly ClientCategoryRule[];
	originIdentityHeader: string;
	originIdentityValue: string;
	originUserAgent: string;
	originTimeoutMs: number;
	originRetries: number;
	liveFetchTimeoutMs: number;
	pageRefreshSeconds: number;
	notFoundRefreshSeconds: number;
	// Path rules that give groups of pages their own refresh; the first match wins.
	pageGroups: readonly PageGroup[];
	// How many of a group's pages its daily refresh refetches at once.
	pageRefreshConcurrency: number;
	timeZone: string;
	sourceRetrySeconds: number;
	sourceRetryWindowSeconds: number;
	sourceStaleSeconds: number;
	sourcePolicies: Map<string, PolicyPatch>;
	refreshCheckSeconds: number;
	backgroundRefresh?: boolean;
	compressedBodyEntries: number;
}

export class InvalidSettingError extends Error {
	statusCode = 500;
	constructor(message: string) {
		super(`@harperfast/donut-cache: ${message}`);
		this.name = 'InvalidSettingError';
	}
}

type Options = Record<string, unknown>;
type Env = Record<string, string | undefined>;

const isRecord = (value: unknown): value is Options => typeof value === 'object' && value !== null && !Array.isArray(value);

function section(options: Options, name: string): Options {
	const value = options[name];
	if (value === undefined || value === null) return {};
	if (!isRecord(value)) throw new InvalidSettingError(`${name} must be a mapping`);
	return value;
}

function list(value: unknown, name: string): string[] {
	if (value === undefined || value === null || value === '') return [];
	const items = typeof value === 'string' ? value.split(',') : value;
	if (!Array.isArray(items) || !items.every((item) => typeof item === 'string')) throw new InvalidSettingError(`${name} must be a list of strings`);
	return items.map((item) => item.trim()).filter(Boolean);
}

function text(value: unknown, name: string, fallback: string): string {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== 'string') throw new InvalidSettingError(`${name} must be a string`);
	return value;
}

function seconds(value: unknown, name: string, fallback: number, minimum = 0): number {
	if (value === undefined || value === null || value === '') return fallback;
	const number = typeof value === 'string' ? Number(value) : value;
	if (typeof number !== 'number' || !Number.isInteger(number) || number < 0) {
		throw new InvalidSettingError(`${name} must be a non-negative integer, got '${String(value)}'`);
	}
	if (number < minimum) throw new InvalidSettingError(`${name} must be at least ${minimum}, got ${number}`);
	return number;
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;

function headerName(value: unknown, name: string, fallback: string): string {
	const header = (text(value, name, fallback).trim() || fallback).toLowerCase();
	if (!HEADER_NAME.test(header)) throw new InvalidSettingError(`${name} must be an HTTP header name, got '${header}'`);
	return header;
}

// A secret is sent or compared as a header value; one Headers would reject fails at startup, never in a request.
function headerSecret(env: Env, variable: string, name: string): string {
	const value = env[variable]?.trim();
	if (!value) throw new InvalidSettingError(`${name}: environment variable ${variable} must be set`);
	try {
		new Headers({ 'x-check': value });
	} catch {
		throw new InvalidSettingError(`${name}: ${variable} is not a valid HTTP header value`);
	}
	return value;
}

const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::\d{1,5})?$/;

function hosts(value: unknown, name: string): Set<string> {
	const result = new Set<string>();
	for (const host of list(value, name).map((item) => item.toLowerCase())) {
		if (!HOST.test(host)) throw new InvalidSettingError(`${name}: '${host}' is not a host name (host or host:port, no scheme or path)`);
		result.add(host.endsWith(':443') ? host.slice(0, -4) : host);
	}
	return result;
}

function clockTime(value: unknown, name: string, timeZone: string): string | null {
	if (value === null) return null;
	if (!isClockTime(value)) throw new InvalidSettingError(`${name} must be HH:MM (24-hour, ${timeZone}), got '${String(value)}'`);
	return value;
}

function policyPatch(value: unknown, name: string, timeZone: string): PolicyPatch {
	if (!isRecord(value)) throw new InvalidSettingError(`${name} must be a mapping`);
	const patch: PolicyPatch = {};
	for (const [field, fieldValue] of Object.entries(value)) {
		const path = `${name}.${field}`;
		switch (field) {
			case 'mode':
				if (!SOURCE_MODES.has(fieldValue as SourcePolicy['mode'])) throw new InvalidSettingError(`${path} must be one of ${[...SOURCE_MODES].join(', ')}`);
				patch.mode = fieldValue as SourcePolicy['mode'];
				break;
			case 'ttlSeconds':
			case 'staleSeconds':
				patch[field] = seconds(fieldValue, path, 0);
				break;
			case 'refreshAt':
				patch.refreshAt = clockTime(fieldValue, path, timeZone);
				break;
			case 'retryUnchanged':
				patch.retryUnchanged = flag(fieldValue, path, false);
				break;
			case 'timeZone':
				if (!isTimeZone(fieldValue)) throw new InvalidSettingError(`${path} must be an IANA time zone, got '${String(fieldValue)}'`);
				patch.timeZone = fieldValue;
				break;
			default:
				throw new InvalidSettingError(`${path} is not a source policy field`);
		}
	}
	return patch;
}

function servedPath(value: unknown): string {
	const path = text(value, 'path', '').trim();
	if (!/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(path)) throw new InvalidSettingError(`path must be where the edge sends requests, such as /bot, got '${path}'`);
	return path;
}

function flag(value: unknown, name: string, fallback: boolean): boolean {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== 'boolean') throw new InvalidSettingError(`${name} must be true or false`);
	return value;
}

// Each group is { name, match, refreshSeconds | refreshAt, timeZone?, originMaxAge? { min, max } }; match is a regular
// expression tested against the page's path and allowlisted query.
function pageGroups(value: unknown, timeZone: string): readonly PageGroup[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw new InvalidSettingError('pages.groups must be a list of groups');
	const names = new Set<string>();
	return value.map((group, index) => {
		const path = `pages.groups[${index}]`;
		if (!isRecord(group)) throw new InvalidSettingError(`${path} must be a mapping`);
		const name = metricLabel(group.name, '', PAGE_LABEL_LENGTH);
		if (!name) throw new InvalidSettingError(`${path}.name must be printable text of 1 to ${PAGE_LABEL_LENGTH} characters`);
		if (names.has(name)) throw new InvalidSettingError(`${path}.name '${name}' is used twice`);
		names.add(name);
		if (typeof group.match !== 'string' || !group.match) throw new InvalidSettingError(`${path}.match must be a regular expression`);
		let pattern: RegExp;
		try {
			pattern = new RegExp(group.match);
		} catch (error) {
			throw new InvalidSettingError(`${path}.match is not a regular expression: ${(error as Error).message}`);
		}
		const groupZone = text(group.timeZone, `${path}.timeZone`, timeZone);
		if (!isTimeZone(groupZone)) throw new InvalidSettingError(`${path}.timeZone must be an IANA time zone, got '${groupZone}'`);
		if (group.refreshSeconds !== undefined && group.refreshAt !== undefined) {
			throw new InvalidSettingError(`${path} takes refreshSeconds or refreshAt, not both`);
		}
		const result: PageGroup = { name, pattern, timeZone: groupZone };
		if (group.refreshSeconds !== undefined) result.refreshSeconds = seconds(group.refreshSeconds, `${path}.refreshSeconds`, 0, 1);
		if (group.refreshAt !== undefined) result.refreshAt = clockTime(group.refreshAt, `${path}.refreshAt`, groupZone) ?? undefined;
		if (group.originMaxAge !== undefined) {
			if (!isRecord(group.originMaxAge)) throw new InvalidSettingError(`${path}.originMaxAge must be { min, max }`);
			const min = seconds(group.originMaxAge.min, `${path}.originMaxAge.min`, 60);
			const max = seconds(group.originMaxAge.max, `${path}.originMaxAge.max`, 86400, 1);
			if (max < min) throw new InvalidSettingError(`${path}.originMaxAge.max must be at least its min`);
			result.originMaxAge = { min, max };
		}
		return result;
	});
}

// Each rule is { category, match }: match is a regular expression, tested case-insensitively against the edge's
// client name and then the user agent. Given rules replace the default AI-agent rules.
function clientCategories(value: unknown): readonly ClientCategoryRule[] {
	if (value === undefined || value === null) return AI_AGENT_CATEGORIES;
	if (!Array.isArray(value)) throw new InvalidSettingError('clients.categories must be a list of { category, match }');
	return value.map((rule, index) => {
		const path = `clients.categories[${index}]`;
		if (!isRecord(rule) || typeof rule.match !== 'string' || !rule.match) throw new InvalidSettingError(`${path} must be { category, match }`);
		const category = metricLabel(rule.category, '');
		if (!category) throw new InvalidSettingError(`${path}.category must be printable text of 1 to 64 characters`);
		try {
			return { category, pattern: new RegExp(rule.match, 'i') };
		} catch (error) {
			throw new InvalidSettingError(`${path}.match is not a regular expression: ${(error as Error).message}`);
		}
	});
}

function appModule(value: unknown): string {
	const path = text(value, 'appModule', '').trim();
	if (!path) throw new InvalidSettingError('appModule must name the module that exports shellApp, relative to the application');
	if (path.startsWith('/') || path.split(/[\\/]/).includes('..')) throw new InvalidSettingError(`appModule must be a path inside the application, got '${path}'`);
	return path;
}

// Settings come from this plugin's section of the host application's config.yaml; secrets come only from the
// environment, named by tokenEnv and identityEnv, so they never sit in a config file.
export function resolveSettings(options: Options, env: Env): ShellSettings {
	const edge = section(options, 'edge');
	const origin = section(options, 'origin');
	const pages = section(options, 'pages');
	const sources = section(options, 'sources');
	const clients = section(options, 'clients');
	if ('token' in edge || 'identityValue' in origin || 'identity' in origin) {
		throw new InvalidSettingError('secrets go in the environment: set edge.tokenEnv and origin.identityEnv to the variables that hold them');
	}
	const originHosts = hosts(options.originHosts, 'originHosts');
	if (originHosts.size === 0) throw new InvalidSettingError('originHosts must list at least one host');
	const timeZone = text(options.timeZone, 'timeZone', 'UTC');
	if (!isTimeZone(timeZone)) throw new InvalidSettingError(`timeZone must be an IANA time zone, got '${timeZone}'`);
	const policies = section(sources, 'policies');
	const appOptions = options.appOptions ?? {};
	if (!isRecord(appOptions)) throw new InvalidSettingError('appOptions must be a mapping');
	return {
		appModule: appModule(options.appModule),
		appOptions,
		path: servedPath(options.path),
		originHosts,
		sourceHosts: hosts(options.sourceHosts, 'sourceHosts'),
		queryAllowlist: new Set(list(options.queryAllowlist, 'queryAllowlist')),
		responseCacheControl: text(options.cacheControl, 'cacheControl', 'no-store'),
		validators: flag(options.validators, 'validators', false),
		edgeTokenHeader: headerName(edge.tokenHeader, 'edge.tokenHeader', 'x-harper-token'),
		edgeToken: headerSecret(env, text(edge.tokenEnv, 'edge.tokenEnv', 'EDGE_TOKEN'), 'edge.tokenEnv'),
		forwardedHostHeader: headerName(edge.forwardedHostHeader, 'edge.forwardedHostHeader', 'x-forwarded-host'),
		clientNameHeader: headerName(clients.nameHeader, 'clients.nameHeader', 'x-harper-client'),
		clientCategories: clientCategories(clients.categories),
		originIdentityHeader: headerName(origin.identityHeader, 'origin.identityHeader', 'x-harper-origin-fetch'),
		originIdentityValue: headerSecret(env, text(origin.identityEnv, 'origin.identityEnv', 'ORIGIN_IDENTITY_VALUE'), 'origin.identityEnv'),
		originUserAgent: text(origin.userAgent, 'origin.userAgent', 'HarperDonutCache/0.1'),
		originTimeoutMs: seconds(origin.timeoutMs, 'origin.timeoutMs', 5000, 1),
		originRetries: seconds(origin.retries, 'origin.retries', 2),
		liveFetchTimeoutMs: seconds(origin.liveTimeoutMs, 'origin.liveTimeoutMs', 2000, 1),
		pageRefreshSeconds: seconds(pages.refreshSeconds, 'pages.refreshSeconds', 86400, 1),
		notFoundRefreshSeconds: seconds(pages.notFoundRefreshSeconds, 'pages.notFoundRefreshSeconds', 3600, 1),
		pageGroups: pageGroups(pages.groups, timeZone),
		pageRefreshConcurrency: seconds(pages.refreshConcurrency, 'pages.refreshConcurrency', 4, 1),
		timeZone,
		sourceRetrySeconds: seconds(sources.retrySeconds, 'sources.retrySeconds', 300, 1),
		sourceRetryWindowSeconds: seconds(sources.retryWindowSeconds, 'sources.retryWindowSeconds', 7200),
		sourceStaleSeconds: seconds(sources.staleSeconds, 'sources.staleSeconds', 900),
		sourcePolicies: new Map(Object.entries(policies).map(([id, patch]) => [id, policyPatch(patch, `sources.policies.${id}`, timeZone)])),
		refreshCheckSeconds: seconds(sources.refreshCheckSeconds, 'sources.refreshCheckSeconds', 60, 1),
		backgroundRefresh: flag(sources.backgroundRefresh, 'sources.backgroundRefresh', true),
		compressedBodyEntries: seconds(options.compressedBodyEntries, 'compressedBodyEntries', 2000, 1),
	};
}
