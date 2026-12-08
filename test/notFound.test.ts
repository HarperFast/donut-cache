import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalLinkMatches } from '../src/notFound.ts';

const NOT_FOUND = /\/404-page-not-found\.html(?:[?#]|$)/i;

test("recognizes a site's 200 not-found page by its canonical link, in either attribute order", () => {
	assert.equal(canonicalLinkMatches('<head><title>Page not found</title><link rel="canonical" href="https://www.example.com/404-page-not-found.html"/></head>', NOT_FOUND), true);
	assert.equal(canonicalLinkMatches('<link href="https://www.example.com/404-page-not-found.html" rel="canonical">', NOT_FOUND), true);
	assert.equal(canonicalLinkMatches('<link rel="canonical" href="https://www.example.com/plans.html"/><a href="/404-page-not-found.html">x</a>', NOT_FOUND), false);
});

test('reads the canonical link by its attributes, not by text that merely contains them', () => {
	assert.ok(canonicalLinkMatches('<link rel = "canonical" href="https://www.example.com/404-page-not-found.html">', NOT_FOUND));
	assert.ok(!canonicalLinkMatches('<link data-rel="canonical" href="https://www.example.com/404-page-not-found.html"><link rel="canonical" href="https://www.example.com/a.html">', NOT_FOUND));
	assert.ok(!canonicalLinkMatches('<link rel="canonical" data-href="https://www.example.com/404-page-not-found.html" href="https://www.example.com/a.html">', NOT_FOUND));
});

test('a global pattern gives the same answer every time', () => {
	const global = /not-found/g;
	const html = '<link rel="canonical" href="https://www.example.com/not-found.html">';
	assert.equal(canonicalLinkMatches(html, global), true);
	assert.equal(canonicalLinkMatches(html, global), true);
});
