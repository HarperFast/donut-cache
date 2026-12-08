import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClassifyClient } from './client.ts';
import { shortHash } from './hash.ts';
import type { SourceHttp } from './origin.ts';
import type { OutputDefinition } from './output.ts';
import { SOURCE_MODES, type SourceMode, type SourcePolicy, type UnfilledCheck } from './pageData.ts';
import { RequestParams, type RequestParam } from './params.ts';
import type { PolicyPatch, ShellSettings } from './settings.ts';
import { resolveStripOptions, type ResolvedStripOptions, type StripOptions } from './strip.ts';
import type { Binder } from './template.ts';

// What a source's fetch gets besides its keys: the HTTP client for this fetch (live or scheduled), the time, and the
// policy it is fetched under.
export interface SourceRequest extends SourceHttp {
	now: number;
	policy: SourcePolicy;
}

export interface SourceDefinition {
	id: string;
	// The source's policy before config (sources.policies) and SourcePolicy rows override it. Unset fields take the
	// plugin's defaults: ttlSeconds 0, refreshAt none, retryUnchanged false, staleSeconds sources.staleSeconds,
	// timeZone the configured one.
	defaultPolicy: PolicyPatch & { mode: SourceMode };
	// Answers the keys it has data for. A key left out is withheld; an empty or malformed answer must be left out, so
	// the last good data stands in. Reject only when the whole fetch failed. The scheduled and perRequest modes need
	// it; a source that is only pushed or local has none.
	fetch?(keys: string[], request: SourceRequest): Promise<Map<string, unknown>>;
	// False for data the publisher has not yet updated for the policy's latest daily time: it is served, and checked
	// again every sources.retrySeconds while retryUnchanged allows.
	isCurrent?(data: unknown, now: number, policy: SourcePolicy): boolean;
}

export interface TemplateCode {
	// Files or directories (read recursively) of the code that builds templates: binders and whatever they import.
	files: readonly (string | URL)[];
	// Values binders copy into slots from outside the page, such as a default ZIP code.
	values?: Readonly<Record<string, unknown>>;
}

export interface ShellApp {
	binders: readonly Binder[];
	sources: readonly SourceDefinition[];
	params?: readonly RequestParam[];
	strip?: StripOptions;
	// Text the site writes only while a value is missing (an unfilled "!currentDate"); a rendered slot that still
	// carries it gets its withheld form. NaN, undefined, null, Invalid Date and a bare $ or % are always caught.
	placeholders?: readonly RegExp[];
	// The app's own check of each rendered slot, beside the built-in ones: true when the slot still carries something
	// written only for missing data, such as an embedded JSON block that no longer parses. The built-in checks read
	// only text a reader sees, never script or style contents.
	isUnfilled?: UnfilledCheck;
	// Further responses built from the same pages and values, each at its own path: a JSON feed, a page in another
	// format.
	outputs?: readonly OutputDefinition[];
	// A 200 page that is really the site's not-found page; it is stored as a 404.
	isNotFound?(html: string, url: string): boolean;
	// Who a request is from, for metrics: given the default classification (from clients.nameHeader and
	// clients.categories), return the app's own, e.g. parsed from an edge's bot-classification header.
	classify?: ClassifyClient;
	// The page's label in metrics, from its origin URL. Each label is its own series, so return a small fixed set
	// (a page type, a section), never the path itself. Default: the page group's name, else 'other'.
	metricPage?(url: string): string;
	templateCode: TemplateCode;
}

export interface ShellAppContext {
	// The plugin's appOptions from config.yaml, for the app to validate.
	options: Record<string, unknown>;
}

// What appModule exports as shellApp.
export type ShellAppExport = ShellApp | ((context: ShellAppContext) => ShellApp | Promise<ShellApp>);

export interface ResolvedApp {
	binders: ReadonlyMap<string, Binder>;
	binderList: readonly Binder[];
	sources: ReadonlyMap<string, SourceDefinition>;
	params: RequestParams;
	strip: ResolvedStripOptions;
	placeholders: readonly RegExp[];
	isUnfilled?: UnfilledCheck;
	outputs: readonly OutputDefinition[];
	isNotFound(html: string, url: string): boolean;
	classify?: ClassifyClient;
	metricPage?: (url: string) => string;
	buildId: string;
}

export class InvalidAppError extends Error {
	statusCode = 500;
	constructor(message: string) {
		super(`@harperfast/donut-cache app: ${message}`);
		this.name = 'InvalidAppError';
	}
}

// Identity, for type checking an app's definition.
export const defineShellApp = (app: ShellAppExport): ShellAppExport => app;

// The plugin's own template code, beside this module: .ts when run from source, .js once built.
const OWN_EXTENSION = new URL(import.meta.url).pathname.endsWith('.ts') ? '.ts' : '.js';
const PLUGIN_TEMPLATE_CODE = ['template', 'strip'].map((name) => new URL(`${name}${OWN_EXTENSION}`, import.meta.url));

function filesUnder(path: string): string[] {
	if (!statSync(path).isDirectory()) return [path];
	return readdirSync(path, { recursive: true })
		.map((entry) => join(path, String(entry)))
		.filter((file) => statSync(file).isFile())
		.sort();
}

// Stored pages record the code that split them into slots, so a deploy that changes binders, stripping or templates
// rebuilds them instead of serving the old code's templates until they expire. Only that code counts: every rebuild
// refetches each page from the origin.
export function templateBuildId(code: TemplateCode, strip: StripOptions): string {
	if (!code.files.length) throw new InvalidAppError('templateCode.files must list the binders and the code they import');
	const parts: string[] = [];
	for (const entry of [...PLUGIN_TEMPLATE_CODE, ...code.files]) {
		const path = entry instanceof URL ? fileURLToPath(entry) : entry;
		let files: string[];
		try {
			files = filesUnder(path);
		} catch (error) {
			throw new InvalidAppError(`templateCode file ${path} cannot be read: ${(error as Error).message}`);
		}
		for (const file of files) parts.push(`${join(basename(path), relative(path, file))}\n${readFileSync(file, 'utf8')}`);
	}
	parts.push(`values ${JSON.stringify(code.values ?? {})}`, `strip ${JSON.stringify(resolveStripOptions(strip))}`);
	return shortHash(parts.join('\n'));
}

const withoutStatefulFlags = (pattern: RegExp): RegExp =>
	pattern.global || pattern.sticky ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')) : pattern;

const FETCH_MODES: ReadonlySet<SourceMode> = new Set(['scheduled', 'perRequest']);
const URL_PATH = /^(\/[\w.~-]+)+$/;
// One mount must not sit under the other: Harper would hand the inner one's requests to whichever matched first.
const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

function resolveOutputs(outputs: readonly OutputDefinition[], pagePath: string): OutputDefinition[] {
	const names = new Set<string>();
	const paths: string[] = [];
	for (const output of outputs) {
		if (!output.name || names.has(output.name)) throw new InvalidAppError(`output name '${output.name}' must be non-empty and unique`);
		if (!URL_PATH.test(output.path)) throw new InvalidAppError(`output '${output.name}' path must be a path such as /feed, not '${output.path}'`);
		for (const taken of [pagePath, ...paths]) {
			if (overlaps(output.path, taken)) throw new InvalidAppError(`output '${output.name}' path ${output.path} overlaps ${taken}`);
		}
		if (!output.contentType) throw new InvalidAppError(`output '${output.name}' needs a contentType`);
		if (typeof output.render !== 'function') throw new InvalidAppError(`output '${output.name}' has no render`);
		names.add(output.name);
		paths.push(output.path);
	}
	return [...outputs];
}

// Checks an app against itself and the settings, so a broken definition fails at startup rather than in a request.
export function resolveApp(app: ShellApp, settings: Pick<ShellSettings, 'sourcePolicies' | 'path'>, warn: (message: string) => void = () => {}): ResolvedApp {
	const sources = new Map<string, SourceDefinition>();
	for (const source of app.sources ?? []) {
		if (!source.id || source.id.includes(':')) throw new InvalidAppError(`source id '${source.id}' must be non-empty and contain no ':'`);
		if (sources.has(source.id)) throw new InvalidAppError(`source '${source.id}' is defined twice`);
		if (!SOURCE_MODES.has(source.defaultPolicy?.mode)) throw new InvalidAppError(`source '${source.id}' needs defaultPolicy.mode`);
		if (source.fetch !== undefined && typeof source.fetch !== 'function') throw new InvalidAppError(`source '${source.id}' fetch must be a function`);
		if (FETCH_MODES.has(source.defaultPolicy.mode) && !source.fetch) throw new InvalidAppError(`source '${source.id}' is ${source.defaultPolicy.mode} but has no fetch`);
		sources.set(source.id, source);
	}
	const binders = new Map<string, Binder>();
	for (const binder of app.binders ?? []) {
		if (binders.has(binder.id)) throw new InvalidAppError(`binder '${binder.id}' is defined twice`);
		if (!sources.has(binder.source)) throw new InvalidAppError(`binder '${binder.id}' uses source '${binder.source}', which is not defined`);
		binders.set(binder.id, binder);
	}
	for (const id of settings.sourcePolicies.keys()) {
		if (!sources.has(id)) warn(`sources.policies.${id} names no source the app defines`);
	}
	const strip = resolveStripOptions(app.strip);
	return {
		binders,
		binderList: [...binders.values()],
		sources,
		params: new RequestParams(app.params ?? []),
		strip,
		placeholders: (app.placeholders ?? []).map(withoutStatefulFlags),
		isUnfilled: app.isUnfilled,
		outputs: resolveOutputs(app.outputs ?? [], settings.path),
		isNotFound: app.isNotFound ?? (() => false),
		classify: app.classify,
		metricPage: app.metricPage,
		buildId: templateBuildId(app.templateCode, strip),
	};
}

export async function instantiateApp(exported: unknown, context: ShellAppContext): Promise<ShellApp> {
	const app = typeof exported === 'function' ? await (exported as (context: ShellAppContext) => ShellApp | Promise<ShellApp>)(context) : exported;
	if (typeof app !== 'object' || app === null || !Array.isArray((app as ShellApp).binders) || !Array.isArray((app as ShellApp).sources)) {
		throw new InvalidAppError('shellApp must be an app definition (binders, sources, templateCode) or a function returning one');
	}
	return app as ShellApp;
}
