import type { ShellRuntime } from './runtime.ts';

// The worker's runtime, set by handleApplication, for the resources Harper loads from config.yaml's jsResource. Both
// load in the application's scope, so they share this module.
let active: ShellRuntime | undefined;

export const activateRuntime = (runtime: ShellRuntime | undefined): void => {
	active = runtime;
};

export const activeRuntime = (): ShellRuntime | undefined => active;
