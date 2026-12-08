import { chooseEncoding, type CompressedBodyCache } from './compress.ts';

export interface ShellResponse {
	status: number;
	headers: Headers;
	body?: string | Buffer;
}

export interface PassThrough {
	status: number;
	location: string | null;
}

export interface PageResponseInput {
	method: string;
	acceptEncoding: string | null | undefined;
	cacheControl: string;
	// Default text/html.
	contentType?: string;
	contentVersion: string;
	render: () => string;
	compressedBodies: CompressedBodyCache;
	// Send a weak ETag and answer a matching If-None-Match with 304.
	validators?: boolean;
	ifNoneMatch?: string | null;
}

export function textResponse(status: number, message: string): ShellResponse {
	return {
		status,
		headers: new Headers({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }),
		body: `${message}\n`,
	};
}

export function passThroughResponse(origin: PassThrough, cacheControl: string): ShellResponse {
	if (origin.location && origin.status >= 300 && origin.status < 400) {
		return { status: origin.status, headers: new Headers({ 'cache-control': cacheControl, location: origin.location }) };
	}
	if (origin.status === 204 || origin.status === 304) return { status: origin.status, headers: new Headers({ 'cache-control': cacheControl }) };
	return textResponse(origin.status, `Origin returned ${origin.status}`);
}

// Weak, because the br, gzip and identity bodies of one version differ in bytes but not in content.
export const etagOf = (contentVersion: string): string => `W/"${contentVersion}"`;

// If-None-Match compares weakly: any listed tag naming the same version matches, as does *.
function matchesIfNoneMatch(header: string | null | undefined, contentVersion: string): boolean {
	if (!header) return false;
	return header.split(',').some((tag) => {
		const trimmed = tag.trim();
		return trimmed === '*' || trimmed.replace(/^W\//, '') === `"${contentVersion}"`;
	});
}

// Without validators (the default) there is no ETag or Last-Modified and a conditional request gets the full page, so
// no crawler keeps an old copy on Harper's word. With them the ETag is the content version, which changes whenever the
// page or any value in it does. Encoding headers go on HEADs too, so they describe the body a GET would carry.
export function buildPageResponse(input: PageResponseInput): ShellResponse {
	const encoding = chooseEncoding(input.acceptEncoding);
	const headers = new Headers({
		'cache-control': input.cacheControl,
		vary: 'Accept-Encoding',
		'content-type': input.contentType ?? 'text/html; charset=utf-8',
	});
	if (input.validators) {
		headers.set('etag', etagOf(input.contentVersion));
		if (matchesIfNoneMatch(input.ifNoneMatch, input.contentVersion)) {
			headers.delete('content-type');
			return { status: 304, headers };
		}
	}
	if (encoding) headers.set('content-encoding', encoding);
	if (input.method === 'HEAD') return { status: 200, headers };
	const body = encoding ? input.compressedBodies.get(input.contentVersion, encoding, input.render) : input.render();
	return { status: 200, headers, body };
}
