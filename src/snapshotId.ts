// A SourceSnapshot row's id is "<source>:<key>", e.g. "prices:us"; keys may contain colons ("plans:pro:us").
export const snapshotId = (source: string, key: string): string => `${source}:${key}`;

export function parseSnapshotId(id: string): { source: string; key: string } | null {
	const at = id.indexOf(':');
	return at > 0 ? { source: id.slice(0, at), key: id.slice(at + 1) } : null;
}
