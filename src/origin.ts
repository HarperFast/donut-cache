import { setTimeout as sleep } from 'node:timers/promises';
import type { ShellSettings } from './settings.ts';

export interface OriginResponse {
	status: number;
	contentType: string | null;
	location: string | null;
	cacheControl: string | null;
	body: string;
	fetchMs: number;
}

export type OriginConfig = Pick<
	ShellSettings,
	'originIdentityHeader' | 'originIdentityValue' | 'originUserAgent' | 'originTimeoutMs' | 'originRetries'
>;

// statusCode 502/504 lets Harper's staleIfError serve the last good cached value.
export class OriginError extends Error {
	statusCode: number;
	originStatus?: number;
	constructor(message: string, statusCode: number, options?: ErrorOptions & { originStatus?: number }) {
		super(message, options);
		this.name = 'OriginError';
		this.statusCode = statusCode;
		this.originStatus = options?.originStatus;
	}
}

const RETRY_BASE_DELAY_MS = 100;
// Harper releases a cache fill's lock after 10 seconds, and another reader then starts a second fill; every attempt
// and wait of one fetch fits inside this budget.
const FETCH_BUDGET_MS = 9000;
const MIN_ATTEMPT_MS = 250;
// The largest body read; a page or API answer past it is refused, not truncated.
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const RETRYABLE_STATUS = new Set([502, 503, 504]);

export function originRequestHeaders(config: OriginConfig, accept: string): Headers {
	return new Headers({
		'user-agent': config.originUserAgent,
		accept,
		'accept-language': 'en-US',
		[config.originIdentityHeader]: config.originIdentityValue,
	});
}

const isTimeout = (error: unknown): boolean => error instanceof DOMException && error.name === 'TimeoutError';
const isRetryable = (error: unknown): boolean => error instanceof TypeError || isTimeout(error);

async function readBody(response: Response, url: string): Promise<string> {
	const declared = Number(response.headers.get('content-length'));
	if (declared > MAX_BODY_BYTES || !response.body) {
		await response.body?.cancel().catch(() => {});
		if (declared > MAX_BODY_BYTES) throw new OriginError(`Origin body for ${url} is over ${MAX_BODY_BYTES} bytes`, 502, { originStatus: response.status });
		return '';
	}
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.byteLength;
		if (size > MAX_BODY_BYTES) {
			await response.body.cancel().catch(() => {});
			throw new OriginError(`Origin body for ${url} is over ${MAX_BODY_BYTES} bytes`, 502, { originStatus: response.status });
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString('utf8');
}

// Redirects pass through to the client rather than being followed, so the cache never stores a page under the wrong URL.
// Only a 200's body is read. Network errors, timeouts and 502/503/504 are retried while the budget lasts.
export async function requestOrigin(
	url: string,
	accept: string,
	config: OriginConfig,
	fetchImpl: typeof fetch = fetch,
	form?: URLSearchParams
): Promise<OriginResponse> {
	const headers = originRequestHeaders(config, accept);
	if (form) headers.set('content-type', 'application/x-www-form-urlencoded; charset=UTF-8');
	const start = performance.now();
	const deadline = start + FETCH_BUDGET_MS;
	for (let attempt = 0; ; attempt++) {
		const timeoutMs = Math.min(config.originTimeoutMs, deadline - performance.now());
		let failure: unknown;
		try {
			const response = await fetchImpl(url, {
				method: form ? 'POST' : 'GET',
				headers,
				body: form?.toString(),
				redirect: 'manual',
				signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
			});
			if (!RETRYABLE_STATUS.has(response.status)) {
				const body = response.status === 200 ? await readBody(response, url) : '';
				if (response.status !== 200) await response.body?.cancel().catch(() => {});
				return {
					status: response.status,
					contentType: response.headers.get('content-type'),
					location: response.headers.get('location'),
					cacheControl: response.headers.get('cache-control'),
					body,
					fetchMs: performance.now() - start,
				};
			}
			await response.body?.cancel().catch(() => {});
			failure = new OriginError(`Origin answered ${response.status} for ${url}`, response.status === 504 ? 504 : 502, { originStatus: response.status });
		} catch (error) {
			if (error instanceof OriginError || !isRetryable(error)) throw error instanceof OriginError ? error : wrap(url, attempt, error);
			failure = error;
		}
		const delay = RETRY_BASE_DELAY_MS * 2 ** attempt;
		if (attempt >= config.originRetries || deadline - performance.now() - delay < MIN_ATTEMPT_MS) {
			throw failure instanceof OriginError ? failure : wrap(url, attempt, failure);
		}
		await sleep(delay);
	}
}

const wrap = (url: string, attempt: number, error: unknown): OriginError =>
	new OriginError(`Origin fetch failed for ${url} after ${attempt + 1} attempt(s)`, isTimeout(error) ? 504 : 502, { cause: error });

export const fetchOrigin = (url: string, config: OriginConfig, fetchImpl: typeof fetch = fetch): Promise<OriginResponse> =>
	requestOrigin(url, 'text/html,application/xhtml+xml', config, fetchImpl);

export interface JsonRequestOptions {
	// Sent as an application/x-www-form-urlencoded POST.
	form?: URLSearchParams;
	// For an API that returns JSON with &lt; &gt; &quot; &amp; escaped, which the site unescapes before parsing.
	htmlEscaped?: boolean;
}

const unescapeHtml = (text: string): string =>
	text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

export async function fetchOriginJson(
	url: string,
	config: OriginConfig,
	fetchImpl: typeof fetch = fetch,
	options: JsonRequestOptions = {}
): Promise<unknown> {
	const response = await requestOrigin(url, 'application/json', config, fetchImpl, options.form);
	if (response.status !== 200) throw new OriginError(`Origin returned ${response.status} for ${url}`, 502);
	try {
		return JSON.parse(options.htmlEscaped ? unescapeHtml(response.body) : response.body);
	} catch (error) {
		throw new OriginError(`Origin returned invalid JSON for ${url}`, 502, { cause: error });
	}
}

// The HTTP access a source's fetch gets. live: a request is waiting (a perRequest source), so one attempt within the live
// timeout; otherwise the origin timeout and retries. Only https URLs on originHosts or sourceHosts are fetched, so
// Harper's identity header reaches no other host.
export interface SourceHttp {
	live: boolean;
	json(url: string, options?: JsonRequestOptions): Promise<unknown>;
	request(url: string, accept: string, form?: URLSearchParams): Promise<OriginResponse>;
}

export type HttpSettings = OriginConfig & Pick<ShellSettings, 'liveFetchTimeoutMs' | 'originHosts' | 'sourceHosts'>;

export class DisallowedSourceUrlError extends Error {
	statusCode = 500;
	constructor(url: string) {
		super(`Sources may fetch only https URLs on originHosts or sourceHosts, not ${url}`);
		this.name = 'DisallowedSourceUrlError';
	}
}

function checkSourceUrl(url: string, settings: HttpSettings): void {
	let parsed: URL | null = null;
	try {
		parsed = new URL(url);
	} catch {
		// reported below
	}
	const allowed =
		parsed?.protocol === 'https:' && !parsed.username && !parsed.password && (settings.originHosts.has(parsed.host) || settings.sourceHosts.has(parsed.host));
	if (!allowed) throw new DisallowedSourceUrlError(url);
}

export function sourceHttp(settings: HttpSettings, live: boolean, fetchImpl: typeof fetch = fetch): SourceHttp {
	const config: OriginConfig = live ? { ...settings, originTimeoutMs: settings.liveFetchTimeoutMs, originRetries: 0 } : settings;
	return {
		live,
		async json(url, options) {
			checkSourceUrl(url, settings);
			return fetchOriginJson(url, config, fetchImpl, options);
		},
		async request(url, accept, form) {
			checkSourceUrl(url, settings);
			return requestOrigin(url, accept, config, fetchImpl, form);
		},
	};
}
