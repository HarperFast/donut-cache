import { timingSafeEqual } from 'node:crypto';
import type { ShellSettings } from './settings.ts';
import { classifyClient, type ClassifyClient, type ClientClass } from './client.ts';
import { RequestParams, type ParamValues } from './params.ts';

// Harper's headers return a list for a repeated header; the first value is the one that counts here.
type HeaderValue = string | string[] | null | undefined;

export interface IncomingRequest {
	method: string;
	url: string;
	headers: { get(name: string): HeaderValue };
}

export const headerOf = (headers: IncomingRequest['headers'], name: string): string | null => {
	const value = headers.get(name);
	return (Array.isArray(value) ? value[0] : value) ?? null;
};

export interface ShellTarget {
	originUrl: string;
	client: ClientClass;
	request: ParamValues;
}

export class RequestRejectedError extends Error {
	statusCode: number;
	constructor(message: string, statusCode: number) {
		super(message);
		this.name = 'RequestRejectedError';
		this.statusCode = statusCode;
	}
}

export type RequestSettings = Pick<
	ShellSettings,
	| 'originIdentityHeader'
	| 'edgeTokenHeader'
	| 'edgeToken'
	| 'forwardedHostHeader'
	| 'originHosts'
	| 'queryAllowlist'
	| 'clientNameHeader'
	| 'clientCategories'
>;

export interface RequestOptions {
	params?: RequestParams;
	classify?: ClassifyClient;
}

const NO_PARAMS = new RequestParams();

const tokensMatch = (presented: string, expected: string): boolean => {
	const presentedBytes = Buffer.from(presented);
	const expectedBytes = Buffer.from(expected);
	return presentedBytes.length === expectedBytes.length && timingSafeEqual(presentedBytes, expectedBytes);
};

const normalizedSearch = (search: string, allowlist: Set<string>): string => {
	if (!search || allowlist.size === 0) return '';
	const kept = [...new URLSearchParams(search)].filter(([name]) => allowlist.has(name));
	if (kept.length === 0) return '';
	kept.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `?${new URLSearchParams(kept).toString()}`;
};

// The stored page's key for an absolute URL Harper may fetch (https on an allowed host, no credentials, only
// allowlisted query parameters), the same key a request for that page resolves to; null for any other URL, so the
// origin identity header is never sent elsewhere. A host listed with a port matches only that port.
export function originUrlOf(raw: string, settings: Pick<ShellSettings, 'originHosts' | 'queryAllowlist'>): string | null {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !settings.originHosts.has(parsed.host)) return null;
	return `${parsed.origin}${parsed.pathname}${normalizedSearch(parsed.search.slice(1), settings.queryAllowlist)}`;
}

// `url` is the request path after Harper strips the plugin's path mount.
export function resolveRequest(request: IncomingRequest, settings: RequestSettings, options: RequestOptions = {}): ShellTarget {
	if (headerOf(request.headers, settings.originIdentityHeader) !== null) {
		throw new RequestRejectedError('Loop detected', 508);
	}
	const token = headerOf(request.headers, settings.edgeTokenHeader);
	if (!token || !tokensMatch(token, settings.edgeToken)) {
		throw new RequestRejectedError('Forbidden', 403);
	}
	if (request.method !== 'GET' && request.method !== 'HEAD') {
		throw new RequestRejectedError('Method not allowed', 405);
	}
	const host = headerOf(request.headers, settings.forwardedHostHeader)?.trim().toLowerCase();
	if (!host) throw new RequestRejectedError(`Missing ${settings.forwardedHostHeader}`, 400);
	if (!settings.originHosts.has(host)) throw new RequestRejectedError('Host not allowed', 403);

	const queryStart = request.url.indexOf('?');
	let path = queryStart === -1 ? request.url : request.url.slice(0, queryStart);
	const search = queryStart === -1 ? '' : request.url.slice(queryStart + 1);
	if (!path.startsWith('/')) path = `/${path}`;

	// Concatenated, then checked: new URL(path, base) would let a path like //evil.example change the host.
	let parsed: URL;
	try {
		parsed = new URL(`https://${host}${path}`);
	} catch {
		throw new RequestRejectedError('Invalid path', 400);
	}
	if (parsed.host !== host) throw new RequestRejectedError('Invalid path', 400);

	return {
		originUrl: `${parsed.origin}${parsed.pathname}${normalizedSearch(search, settings.queryAllowlist)}`,
		client: classifyClient({ header: (name) => headerOf(request.headers, name) }, settings, options.classify),
		request: (options.params ?? NO_PARAMS).read(search),
	};
}
