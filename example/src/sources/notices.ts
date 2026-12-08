import type { SourceDefinition } from '@harperfast/donut-cache';
import { NOTICES_SOURCE } from '../site.ts';

// Key: a region. A feed pushes each region's notice through POST /admin/push, { "text": null } for a region with none;
// the plugin never fetches it. A notice pushed without validUntil stays good for a day.
export const noticesSource: SourceDefinition = {
	id: NOTICES_SOURCE,
	defaultPolicy: { mode: 'pushed', ttlSeconds: 86400 },
};
