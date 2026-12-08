import { Resource, type Context } from 'harper';
import { activeRuntime } from './active.ts';
import { purge, PurgeError, type PurgeRequest, type PurgeResult } from './purge.ts';
import { push, type PushRequest, type PushResult } from './push.ts';
import type { ShellRuntime } from './runtime.ts';

// The admin endpoints are for operators and feeds: a super user only.
function adminRuntime(context: Context | undefined): ShellRuntime {
	if (!context?.user?.role?.permission?.super_user) throw new PurgeError('Forbidden', 403);
	const runtime = activeRuntime();
	if (!runtime) throw new PurgeError('@harperfast/donut-cache is not running on this worker; see the log for why', 503);
	return runtime;
}

class Purge extends Resource {
	static loadAsInstance = false;

	async post(_target: unknown, data: PurgeRequest): Promise<PurgeResult> {
		return purge(adminRuntime(this.getContext() as Context | undefined), data);
	}
}

class Push extends Resource {
	static loadAsInstance = false;

	async post(_target: unknown, data: PushRequest): Promise<PushResult> {
		return push(adminRuntime(this.getContext() as Context | undefined), data);
	}
}

// POST /admin/purge and POST /admin/push
export const admin = { purge: Purge, push: Push };
