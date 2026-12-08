import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { server, type Scope } from 'harper';
import { activateRuntime } from './src/active.ts';
import { instantiateApp, resolveApp, type ShellAppExport } from './src/app.ts';
import { handleOutput, handleRequest } from './src/handler.ts';
import { harperStore, registerSources } from './src/harperStore.ts';
import { checkBasePolicies } from './src/policy.ts';
import { startDailyRefresh } from './src/refreshJobs.ts';
import { ShellRuntime } from './src/runtime.ts';
import { resolveSettings, type ShellSettings } from './src/settings.ts';

const optionsOf = (scope: Scope): Record<string, unknown> => (scope.options.getAll() as Record<string, unknown> | undefined) ?? {};

// Runs once per worker after the plugin's tables and resources load. A missing secret or a broken app definition throws,
// so the component fails to load rather than serve pages without its checks.
export async function handleApplication(scope: Scope): Promise<void> {
	if (!scope.server?.http) throw new Error('@harperfast/donut-cache: this Harper has no server.http to serve pages from');
	const settings = resolveSettings(optionsOf(scope), process.env);
	const module = (await import(pathToFileURL(join(scope.directory, settings.appModule)).href)) as { shellApp?: ShellAppExport };
	if (!module.shellApp) throw new Error(`@harperfast/donut-cache: ${settings.appModule} must export shellApp`);
	const app = resolveApp(await instantiateApp(module.shellApp, { options: settings.appOptions }), settings, (message) => scope.logger.warn?.(message));
	checkBasePolicies(app.sources.values(), settings);

	const runtime = new ShellRuntime({
		app,
		settings,
		store: harperStore,
		logger: scope.logger,
		analytics: (value, metric, ...dimensions) => server.recordAnalytics(value, metric, dimensions[0], dimensions[1], dimensions[2]),
	});
	registerSources(() => runtime);
	activateRuntime(runtime);
	scope.server!.http((request) => handleRequest(runtime, request), { urlPath: settings.path });
	for (const output of app.outputs) scope.server!.http((request) => handleOutput(runtime, output, request), { urlPath: output.path });

	const stopRefresh = (server as { workerIndex?: number }).workerIndex === 0 ? startDailyRefresh(runtime) : undefined;
	scope.on('close', () => {
		stopRefresh?.();
		activateRuntime(undefined);
	});

	// config.yaml edits apply without a restart, except where the plugin is mounted and which app module it loaded.
	scope.options.on('change', () => {
		let next: ShellSettings;
		try {
			next = resolveSettings(optionsOf(scope), process.env);
			checkBasePolicies(app.sources.values(), next);
		} catch (error) {
			scope.logger.error?.(`Keeping the running settings: ${(error as Error).message}`);
			return;
		}
		const { path, appModule, appOptions } = runtime.settings;
		if (next.path !== path || next.appModule !== appModule || JSON.stringify(next.appOptions) !== JSON.stringify(appOptions)) {
			scope.logger.warn?.('path, appModule and appOptions take effect when Harper restarts');
		}
		runtime.settings = { ...next, path, appModule, appOptions };
	});
}
