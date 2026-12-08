import type { ClientClass } from './client.ts';
import { shortHash } from './hash.ts';
import type { ShellTarget } from './request.ts';
import type { ShellRuntime } from './runtime.ts';
import { createShellState, type StatePage } from './state.ts';

export interface OutputContext {
	// The origin URL the request names: the forwarded host and the path below the output's mount.
	url: string;
	client: ClientClass;
	// A request parameter the app declares, as read from the query string.
	param(name: string): string | null;
	values(source: string, keys: readonly string[]): Promise<Map<string, unknown>>;
	// A page filled as it is served, with the request's parameters; default the page context.url names.
	page(url?: string): Promise<StatePage>;
}

export interface OutputDefinition {
	name: string;
	// Where it is served, such as /feed. A request below it, /feed/plans.html, names that page in context.url.
	path: string;
	contentType: string;
	// The body is cached and validated by what render reads through its context, so it must depend on nothing else. An
	// error with a 4xx statusCode is answered with that status and message; any other is logged and answered 500.
	render(context: OutputContext): string | Promise<string>;
}

export interface TrackedContext {
	context: OutputContext;
	// The content version of what was read so far.
	version(): string;
	withheldSources(): string[];
}

// Records every read, so a body is identified by its inputs whatever order render made them in.
export function trackedContext(runtime: ShellRuntime, output: OutputDefinition, target: ShellTarget): TrackedContext {
	const state = createShellState(runtime);
	const reads = new Set<string>();
	const withheld = new Set<string>();
	const { params } = runtime.app;
	const context: OutputContext = {
		url: target.originUrl,
		get client() {
			reads.add(`client:${JSON.stringify(target.client)}`);
			return target.client;
		},
		param(name) {
			if (!params.has(name)) throw new Error(`Output ${output.name} reads request parameter ${name}, which the app does not declare`);
			reads.add(`param:${params.version(name, target.request)}`);
			return target.request[name] ?? null;
		},
		async values(source, keys) {
			const result = await state.values(source, keys);
			for (const version of result.versions) reads.add(version);
			for (const { source: withheldSource } of result.withheld) withheld.add(withheldSource);
			return result.values;
		},
		async page(url = target.originUrl) {
			const page = await state.page(url, target.request);
			reads.add(`page:${page.version}`);
			for (const { source } of page.withheld) withheld.add(source);
			return page;
		},
	};
	return {
		context,
		version: () => shortHash(['output', output.name, target.originUrl, ...[...reads].sort()].join('|')),
		withheldSources: () => [...withheld].sort(),
	};
}
