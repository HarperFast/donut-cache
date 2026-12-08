// What an application imports: the types its binders, sources and params implement, and the helpers they share with
// the engine. Nothing here imports harper, so an app's unit tests run without it.
export {
	defineShellApp,
	type ShellApp,
	type ShellAppContext,
	type ShellAppExport,
	type SourceDefinition,
	type SourceRequest,
	type TemplateCode,
} from './app.ts';
export {
	buildTemplate,
	escapeHtml,
	renderElement,
	renderElementHtml,
	renderTemplate,
	renderVoidElement,
	type Binder,
	type FoundSlot,
	type PageTemplate,
	type SiteDivergence,
	type SlotSpec,
} from './template.ts';
export { RequestParams, type ParamValues, type RequestParam } from './params.ts';
export { collapseWhitespace, parseHtml, removeScriptOnlyAttributes, strippedHtml, stripPage, type StripOptions } from './strip.ts';
export { AI_AGENT_CATEGORIES, categoryOf, type ClassifyClient, type ClientCategoryRule, type ClientClass, type ClientRequest } from './client.ts';
export { canonicalLinkMatches } from './notFound.ts';
export { isClockTime, lastDailyTime, localDate, nextDailyTime } from './schedule.ts';
export {
	contentVersion,
	hasPlaceholder,
	renderPage,
	resolvePageData,
	type PageData,
	type PageKind,
	type RenderOptions,
	type Snapshot,
	type SourceAccess,
	type SourceMode,
	type SourcePolicy,
	type UnfilledCheck,
	type Withheld,
} from './pageData.ts';
export type { OutputContext, OutputDefinition } from './output.ts';
export { shellState, createShellState, StateError, type ShellState, type SourceValues, type StatePage } from './state.ts';
export { push, PushError, type PushRecord, type PushRequest, type PushResult } from './push.ts';
export type { JsonRequestOptions, OriginResponse, SourceHttp } from './origin.ts';
export type { PolicyPatch } from './settings.ts';

// The engine without Harper's tables, for tests and for embedding it elsewhere.
export { resolveApp, instantiateApp, type ResolvedApp } from './app.ts';
export { resolveSettings, type ShellSettings } from './settings.ts';
export { ShellRuntime, type Analytics, type RuntimeDeps, type ShellLogger } from './runtime.ts';
export { handleOutput, handleRequest } from './handler.ts';
export { purge, type PurgeRequest, type PurgeResult } from './purge.ts';
export { loadPageShell, loadSnapshot, type SourceContext } from './sources.ts';
export type { PageShell, PushedRecord, ShellStore, SnapshotRow, SourceSnapshot } from './store.ts';
export type { ShellResponse } from './response.ts';
export type { IncomingRequest, ShellTarget } from './request.ts';
export { checkBasePolicies } from './policy.ts';
