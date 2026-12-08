import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

export type ContentEncoding = 'br' | 'gzip';

const BROTLI_QUALITY = 5;
const GZIP_LEVEL = 6;

export function chooseEncoding(acceptEncoding: string | null | undefined): ContentEncoding | null {
	if (!acceptEncoding) return null;
	const accepted = new Map<string, number>();
	for (const part of acceptEncoding.toLowerCase().split(',')) {
		const [name, ...params] = part.trim().split(';');
		const qParam = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
		const quality = qParam ? Number(qParam.slice(2)) : 1;
		accepted.set(name.trim(), Number.isFinite(quality) ? quality : 0);
	}
	const qualityOf = (encoding: ContentEncoding) => accepted.get(encoding) ?? accepted.get('*') ?? 0;
	const br = qualityOf('br');
	const gzip = qualityOf('gzip');
	if (br > 0 && br >= gzip) return 'br';
	return gzip > 0 ? 'gzip' : null;
}

const compress = (body: string, encoding: ContentEncoding): Buffer =>
	encoding === 'br'
		? brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } })
		: gzipSync(body, { level: GZIP_LEVEL });

// Keyed by content version, which changes whenever the page or any value in it changes; the cap bounds memory.
export class CompressedBodyCache {
	#entries = new Map<string, Buffer>();
	#maxEntries: number;

	constructor(maxEntries: number) {
		this.#maxEntries = maxEntries;
	}

	get(contentVersion: string, encoding: ContentEncoding, render: () => string): Buffer {
		const key = `${encoding}:${contentVersion}`;
		let compressed = this.#entries.get(key);
		if (compressed) {
			this.#entries.delete(key);
		} else {
			compressed = compress(render(), encoding);
			if (this.#entries.size >= this.#maxEntries) this.#entries.delete(this.#entries.keys().next().value!);
		}
		this.#entries.set(key, compressed);
		return compressed;
	}
}
