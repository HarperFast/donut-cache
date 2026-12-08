import { resolveApp, type ShellApp } from '../../src/app.ts';
import { ShellRuntime } from '../../src/runtime.ts';
import { MemoryStore } from './memoryStore.ts';
import { settingsWith } from './settings.ts';

export interface TestRuntime {
	runtime: ShellRuntime;
	store: MemoryStore;
	warnings: string[];
	metrics: [number, string, ...string[]][];
}

const TEMPLATE_CODE = { files: [new URL('../../src/template.ts', import.meta.url)] };

export function testRuntime(app: Partial<ShellApp>, options: Record<string, unknown> = {}, fetchImpl?: typeof fetch): TestRuntime {
	const settings = settingsWith(options);
	const store = new MemoryStore();
	const warnings: string[] = [];
	const metrics: [number, string, ...string[]][] = [];
	const resolved = resolveApp({ binders: [], sources: [], templateCode: TEMPLATE_CODE, ...app }, settings, (message) => warnings.push(message));
	const runtime = new ShellRuntime({
		app: resolved,
		settings,
		store,
		fetchImpl,
		logger: { warn: (message) => warnings.push(message), info: () => {} },
		analytics: (value, metric, ...dimensions) => metrics.push([value, metric, ...dimensions]),
	});
	store.runtime = runtime;
	return { runtime, store, warnings, metrics };
}

export type FakeRoute = (url: URL, init: RequestInit) => Response | Promise<Response>;

// A fetch that answers from a route function and records what it was asked, with the headers it was sent.
export function fakeFetch(route: FakeRoute): { fetch: typeof fetch; calls: { url: string; headers: Headers; method: string }[] } {
	const calls: { url: string; headers: Headers; method: string }[] = [];
	const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
		const url = new URL(String(input));
		calls.push({ url: url.href, headers: new Headers(init.headers), method: init.method ?? 'GET' });
		return route(url, init);
	}) as typeof fetch;
	return { fetch: fetchImpl, calls };
}

export const html = (body: string, status = 200): Response => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
export const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
