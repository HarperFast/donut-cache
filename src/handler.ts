import { trackedContext, type OutputDefinition } from './output.ts';
import { fillPage, readPage } from './page.ts';
import { headerOf, RequestRejectedError, resolveRequest, type IncomingRequest, type ShellTarget } from './request.ts';
import { buildPageResponse, passThroughResponse, textResponse, type ShellResponse } from './response.ts';
import type { ShellRuntime } from './runtime.ts';
import type { PageShell } from './store.ts';

// Checks the request against the edge's contract; a rejected request gets its answer instead of a target.
function targetOf(runtime: ShellRuntime, request: IncomingRequest): ShellTarget | ShellResponse {
	try {
		return resolveRequest(request, runtime.settings, { params: runtime.app.params, classify: runtime.app.classify });
	} catch (error) {
		if (error instanceof RequestRejectedError) return textResponse(error.statusCode, error.message);
		throw error;
	}
}

// How often clients send validators, whether or not they are on.
function ifNoneMatchOf(runtime: ShellRuntime, request: IncomingRequest, target: ShellTarget): string | null {
	const ifNoneMatch = headerOf(request.headers, 'if-none-match');
	const conditional = ifNoneMatch ? 'if-none-match' : headerOf(request.headers, 'if-modified-since') ? 'if-modified-since' : null;
	if (conditional) runtime.analytics(1, 'donut-conditional-request', target.client.name, conditional);
	return ifNoneMatch;
}

function markWithheld(runtime: ShellRuntime, response: ShellResponse, sources: string[], target: ShellTarget): void {
	if (sources.length === 0) return;
	response.headers.set('x-harper-withheld', sources.join(', '));
	for (const source of sources) runtime.analytics(1, 'donut-source-withheld', source, target.client.name);
}

// Stamps the timing and client headers every answer carries, and returns the time Harper spent.
function stamp(response: ShellResponse, target: ShellTarget, startedAt: number, timing: string[]): number {
	const harperMs = performance.now() - startedAt;
	timing.push(`harper;dur=${harperMs.toFixed(1)}`);
	response.headers.set('server-timing', timing.join(', '));
	response.headers.set('x-harper-client-category', target.client.category);
	return harperMs;
}

function finishPage(
	runtime: ShellRuntime,
	response: ShellResponse,
	target: ShellTarget,
	startedAt: number,
	timing: string[],
	kind: string,
	pageCache: string
): ShellResponse {
	const harperMs = stamp(response, target, startedAt, timing);
	response.headers.set('x-cache', pageCache);
	response.headers.set('x-harper-page-kind', kind);
	const page = runtime.pageLabel(target.originUrl);
	runtime.analytics(harperMs, 'donut-response', page, target.client.name, pageCache);
	runtime.analytics(harperMs, 'donut-response-by-category', target.client.category, kind, pageCache);
	if (target.client.device) runtime.analytics(harperMs, 'donut-response-by-device', page, target.client.device, pageCache);
	return response;
}

// Serves one request for a page. Traffic is never throttled: every request is answered from the stored page and
// values, and only misses, due refreshes and per-request sources reach the origin.
export async function handleRequest(runtime: ShellRuntime, request: IncomingRequest): Promise<ShellResponse> {
	const startedAt = performance.now();
	const requestStartedAt = Date.now();
	const target = targetOf(runtime, request);
	if (!('originUrl' in target)) return target;
	const { settings } = runtime;

	let shell: PageShell;
	try {
		shell = await readPage(runtime, target.originUrl);
	} catch (error) {
		runtime.logger.warn?.(`Origin fetch failed for ${target.originUrl}: ${(error as Error).message}`);
		return finishPage(runtime, textResponse(502, 'Origin unavailable'), target, startedAt, [], 'error', 'ERROR');
	}
	const pageCache = shell.fetchedAt >= requestStartedAt ? 'MISS' : 'HIT';
	const timing = pageCache === 'MISS' ? [`origin;dur=${shell.fetchMs.toFixed(1)}`] : [];
	const template = shell.template;
	if (shell.status !== 200 || !template) {
		return finishPage(runtime, passThroughResponse(shell, settings.responseCacheControl), target, startedAt, timing, 'static', pageCache);
	}

	const dataStartedAt = performance.now();
	const page = await fillPage(runtime, target.originUrl, shell, template, target.request);
	const dataMs = performance.now() - dataStartedAt;
	timing.push(`data;dur=${dataMs.toFixed(1)}`);
	runtime.analytics(dataMs, 'donut-data', page.data.kind, target.client.name);

	const response = buildPageResponse({
		method: request.method,
		acceptEncoding: headerOf(request.headers, 'accept-encoding'),
		cacheControl: settings.responseCacheControl,
		contentVersion: page.version,
		validators: settings.validators,
		ifNoneMatch: ifNoneMatchOf(runtime, request, target),
		render: page.render,
		compressedBodies: runtime.compressedBodies,
	});
	markWithheld(runtime, response, [...new Set(page.data.withheld.map(({ source }) => source))], target);
	// Not Age: that would tell any cache between Harper and the client that the response is already this old.
	response.headers.set('x-harper-page-age', String(Math.max(0, Math.floor((Date.now() - shell.fetchedAt) / 1000))));
	return finishPage(runtime, response, target, startedAt, timing, page.data.kind, pageCache);
}

function failedOutput(runtime: ShellRuntime, output: OutputDefinition, target: ShellTarget, error: unknown): ShellResponse {
	const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
	if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) return textResponse(statusCode, (error as Error).message);
	runtime.logger.error?.(`Output ${output.name} failed for ${target.originUrl}: ${error instanceof Error ? error.message : String(error)}`);
	return textResponse(500, 'Output failed');
}

// Serves one request for an app output, under the same request contract, caching and validators as pages.
export async function handleOutput(runtime: ShellRuntime, output: OutputDefinition, request: IncomingRequest): Promise<ShellResponse> {
	const startedAt = performance.now();
	const target = targetOf(runtime, request);
	if (!('originUrl' in target)) return target;
	const { settings } = runtime;
	const tracked = trackedContext(runtime, output, target);
	let response: ShellResponse;
	try {
		const body = await output.render(tracked.context);
		if (typeof body !== 'string') throw new Error('render returned no string');
		response = buildPageResponse({
			method: request.method,
			acceptEncoding: headerOf(request.headers, 'accept-encoding'),
			cacheControl: settings.responseCacheControl,
			contentType: output.contentType,
			contentVersion: tracked.version(),
			validators: settings.validators,
			ifNoneMatch: ifNoneMatchOf(runtime, request, target),
			render: () => body,
			compressedBodies: runtime.compressedBodies,
		});
		markWithheld(runtime, response, tracked.withheldSources(), target);
	} catch (error) {
		response = failedOutput(runtime, output, target, error);
	}
	response.headers.set('x-harper-output', output.name);
	const harperMs = stamp(response, target, startedAt, []);
	runtime.analytics(harperMs, 'donut-output', output.name, target.client.name, String(response.status));
	return response;
}
