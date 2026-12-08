import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RequestParams } from '../src/params.ts';

const zipcode = { name: 'zipcode', read: (query: URLSearchParams) => (/^\d{5}$/.test(query.get('zipcode') ?? '') && query.get('zipcode') !== '00000' ? query.get('zipcode') : null) };

test('reads each declared parameter with its own rules', () => {
	const params = new RequestParams([zipcode, { name: 'region', read: (query) => query.get('region') }]);
	assert.deepEqual(params.read('zipcode=90210&region=ca&utm_source=x'), { zipcode: '90210', region: 'ca' });
	assert.deepEqual(params.read('zipcode=00000'), { zipcode: null, region: null });
	assert.deepEqual(params.names, ['zipcode', 'region']);
});

test('a value that would be unsafe in a key or a log line counts as absent, whatever read returned', () => {
	const params = new RequestParams([{ name: 'raw', read: (query) => query.get('raw') }]);
	for (const raw of ['a%0Ab', '%7Bzipcode%7D', 'x'.repeat(257)]) assert.deepEqual(params.read(`raw=${raw}`), { raw: null }, raw);
	assert.deepEqual(params.read(`raw=${'x'.repeat(256)}`), { raw: 'x'.repeat(256) });
});

test('resolves only declared placeholders in a key', () => {
	const params = new RequestParams([zipcode]);
	const slot = { key: '{zipcode}:{other}', params: { default_zipcode: '60601' } };
	assert.equal(params.resolveKey(slot, { zipcode: '90210' }), '90210:{other}');
	assert.equal(params.resolveKey(slot, { zipcode: null }), '60601:{other}');
	assert.equal(params.resolveKey({ key: 'cd:{zipcode}', params: {} }, {}), 'cd:', 'no value and no default: the key names no data, so it is withheld');
	assert.equal(params.resolveKey({ key: 'static', params: {} }, {}), 'static');
});

test('refuses declarations that could not work', () => {
	assert.throws(() => new RequestParams([{ name: 'zip-code', read: () => null }]), /must match/);
	assert.throws(() => new RequestParams([zipcode, zipcode]), /declared twice/);
	assert.throws(() => new RequestParams([{ name: 'x' } as never]), /no read function/);
});

test('a parameter version defaults to its value, and an undeclared one is marked', () => {
	const params = new RequestParams([zipcode, { name: 'promo', read: () => null, version: (value) => (value ? 'yes' : 'no') }]);
	assert.equal(params.version('zipcode', { zipcode: '90210' }), 'zipcode:"90210"');
	assert.equal(params.version('zipcode', {}), 'zipcode:null');
	assert.equal(params.version('promo', { promo: 'SPRING' }), 'promo:yes');
	assert.equal(params.version('nope', {}), 'nope:undeclared');
});
