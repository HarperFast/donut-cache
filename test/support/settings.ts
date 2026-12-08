import { resolveSettings, type ShellSettings } from '../../src/settings.ts';

export const ENV = { EDGE_TOKEN: 'edge-secret', ORIGIN_IDENTITY_VALUE: 'harper-identity' };

export const BASE_OPTIONS = { appModule: 'src/shell.ts', path: '/bot', originHosts: ['www.example.com'] };

export const settingsWith = (options: Record<string, unknown> = {}, env: Record<string, string> = ENV): ShellSettings =>
	resolveSettings({ ...BASE_OPTIONS, ...options }, env);
