import { sourceAccess } from './access.ts';
import { contentVersion, renderPage, resolvePageData, type PageData } from './pageData.ts';
import type { ParamValues } from './params.ts';
import type { ShellRuntime } from './runtime.ts';
import type { PageShell } from './store.ts';
import type { PageTemplate } from './template.ts';

// A page stored by other template code is rebuilt now, in its own transaction. It is checked on a cached-only read
// first: a normal read of an expired copy would also start a background refetch.
export async function readPage(runtime: ShellRuntime, url: string): Promise<PageShell> {
	const { store, app } = runtime;
	const stored = await store.cachedPage(url).catch(() => undefined);
	return stored?.status === 200 && (!stored.template || stored.builtWith !== app.buildId) ? store.refreshPage(url) : store.page(url);
}

// Logs what a page version leaves out once, not on every request: values withheld as unavailable or too old, and
// values the site's own script would show wrongly, so the site owner can be told what its page gets wrong.
function reportWithheld(runtime: ShellRuntime, version: string, url: string, template: PageTemplate, data: PageData): void {
	if (!runtime.reportedVersions.add(version)) return;
	for (const { source, key, reason } of data.withheld) runtime.logger.warn?.(`Withheld ${source}${key === null ? '' : ` ${key}`} on ${url}: ${reason}`);
	template.slots.forEach((slot, index) => {
		const binder = runtime.app.binders.get(slot.binder);
		const divergence = binder?.divergence?.(slot, data.values.get(slot.source)?.get(data.slotKeys[index]));
		if (!divergence) return;
		runtime.logger.warn?.(`Withheld ${divergence.component} on ${url}: the site would show ${divergence.site}, intended ${divergence.intended}`);
		runtime.analytics(1, 'donut-site-divergence', divergence.component);
	});
}

// A binder rendered text scripts write only for missing or malformed data; its withheld form was served.
function reportPlaceholder(runtime: ShellRuntime, version: string, url: string, binder: string): void {
	runtime.analytics(1, 'donut-rendered-placeholder', binder);
	if (runtime.reportedPlaceholders.add(`${version}|${binder}`)) runtime.logger.warn?.(`Withheld ${binder} on ${url}: it rendered a placeholder`);
}

export interface FilledPage {
	data: PageData;
	// The content version: the page, its stored copy and every value in it.
	version: string;
	// Rendered only when asked, so a cached compressed body costs no render.
	render(): string;
}

export async function fillPage(runtime: ShellRuntime, url: string, shell: PageShell, template: PageTemplate, request: ParamValues): Promise<FilledPage> {
	const { app } = runtime;
	const data = await resolvePageData(template, sourceAccess(runtime), Date.now, request, app.params);
	const version = contentVersion(url, shell.fetchedAt, data);
	reportWithheld(runtime, version, url, template, data);
	return {
		data,
		version,
		render: () =>
			renderPage(template, data, app.binders, {
				placeholders: app.placeholders,
				isUnfilled: app.isUnfilled,
				onPlaceholder: (slot) => reportPlaceholder(runtime, version, url, slot.binder),
			}),
	};
}
