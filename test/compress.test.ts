import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brotliDecompressSync } from 'node:zlib';
import { CompressedBodyCache, chooseEncoding } from '../src/compress.ts';

test('prefers br, falls back to gzip, honors q=0 and wildcards', () => {
	assert.equal(chooseEncoding('gzip, deflate, br'), 'br');
	assert.equal(chooseEncoding('gzip'), 'gzip');
	assert.equal(chooseEncoding('br;q=0, gzip;q=0.5'), 'gzip');
	assert.equal(chooseEncoding('*'), 'br');
	assert.equal(chooseEncoding('identity'), null);
	assert.equal(chooseEncoding(''), null);
	assert.equal(chooseEncoding(null), null);
});

test('renders and compresses once per content version, and evicts the oldest entry at the cap', () => {
	let renders = 0;
	const cache = new CompressedBodyCache(2);
	const first = cache.get('"a"', 'br', () => (renders++, 'hello hello hello'));
	assert.equal(cache.get('"a"', 'br', () => (renders++, 'ignored')), first);
	assert.equal(renders, 1);
	assert.equal(brotliDecompressSync(first).toString(), 'hello hello hello');
	cache.get('"b"', 'gzip', () => 'b body');
	cache.get('"c"', 'gzip', () => 'c body');
	cache.get('"a"', 'br', () => (renders++, 'recompressed'));
	assert.equal(renders, 2);
});

test('picks the encoding the client prefers, by quality', () => {
	assert.equal(chooseEncoding('gzip;q=1, br;q=0.1'), 'gzip');
	assert.equal(chooseEncoding('br;q=0.5, gzip;q=0.5'), 'br');
	assert.equal(chooseEncoding('identity, br;q=0, gzip;q=0'), null);
});
