import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collapseWhitespace, parseHtml, strippedHtml, stripPage } from '../src/strip.ts';

const page = `<!DOCTYPE HTML>
<html lang="en"><head>
<title>Current prices | Example</title>
<meta name="description" content="Today's prices">
<meta name="viewport" content="width=device-width">
<meta name="google-site-verification" content="abc">
<link rel="canonical" href="https://www.example.com/prices.html">
<link rel="stylesheet" href="/site.css">
<link rel="preload" as="script" href="/app.js">
<style>.x{color:red}</style>
<script src="/bot-manager"></script>
<script type="application/ld+json">{"@type":"Product","name":"Plan"}</script>
<!-- CMS component marker -->
</head><body>
<h1 data-cmp-id="h1" onclick="track()">Prices</h1>
<svg aria-hidden="true"><path d="M0 0"/></svg>
<svg role="img" aria-label="Accessible logo"><path d="M1 1"/></svg>
<p class="price" aria-label="price"><span class="apiKey">6.49%</span></p>
<script>window.analytics = 1;</script>
</body></html>`;

const stripped = () => {
	const root = parseHtml(page);
	stripPage(root);
	return root.toString();
};

test('removes scripts, styles, stylesheet and preload links, comments, data-* and on* attributes', () => {
	assert.doesNotMatch(stripped(), /bot-manager|window\.analytics|\.x\{color|site\.css|app\.js|CMS component marker|data-cmp-id|onclick/);
});

test('removes browser-only meta tags and decorative SVGs, keeping labelled ones', () => {
	const html = stripped();
	assert.doesNotMatch(html, /viewport|google-site-verification|M0 0/);
	assert.match(html, /aria-label="Accessible logo"/);
});

test('keeps the title, description, canonical link, JSON-LD, classes, aria and body text', () => {
	const html = stripped();
	assert.match(html, /^<!DOCTYPE HTML>/);
	assert.match(html, /<title>Current prices \| Example<\/title>/);
	assert.match(html, /<meta name="description" content="Today's prices">/);
	assert.match(html, /rel="canonical"/);
	assert.match(html, /<script type="application\/ld\+json">\{"@type":"Product","name":"Plan"\}<\/script>/);
	assert.match(html, /<p class="price" aria-label="price"><span class="apiKey">6\.49%<\/span><\/p>/);
	assert.match(html, /<h1>Prices<\/h1>/);
});

test('collapses whitespace runs to one space, keeping word breaks and preformatted blocks', () => {
	const html = '<p>Rates\n\t  as of</p>\n\n  <span>6.49%</span> <span>APR</span><pre>a\n  b</pre><textarea>x\n y</textarea>';
	assert.equal(collapseWhitespace(html), '<p>Rates as of</p> <span>6.49%</span> <span>APR</span><pre>a\n  b</pre><textarea>x\n y</textarea>');
});

test('leaves JSON-LD byte for byte', () => {
	const jsonLd = '<script type="application/ld+json">{\n  "@type": "FAQPage"\n}</script>';
	assert.equal(collapseWhitespace(`<head>\n${jsonLd}\n</head>`), `<head> ${jsonLd} </head>`);
});

test("removes the app's never-shown blocks, which bots would read as text, and nothing else", () => {
	const html =
		'<main><p>Rates</p><div class="search-parameters" hidden><ul><li>Location</li></ul></div><div class="api-error">Something went wrong.</div><div class="tool"><p class="state-error-msg">Enter a state.</p><h2>Today</h2></div></main>';
	const neverShown = ['.search-parameters', '.api-error', '.tool .state-error-msg'];
	const root = parseHtml(html);
	stripPage(root, { neverShown });
	assert.equal(root.toString(), '<main><p>Rates</p><div class="tool"><h2>Today</h2></div></main>');
	const untouched = parseHtml(html);
	stripPage(untouched);
	assert.match(untouched.toString(), /Something went wrong/, 'without the app list only browser-only markup goes');
});

test('a script inside <pre> is removed, and <pre-…> elements are not preformatted blocks', () => {
	const root = parseHtml('<body><pre>code <script>alert(1)</script></pre><pre-qualify>a   b</pre-qualify></body>');
	stripPage(root);
	assert.equal(collapseWhitespace(root.toString()), '<body><pre>code </pre><pre-qualify>a b</pre-qualify></body>');
});

test('HTML a binder inserts later is stripped with the same options', () => {
	assert.equal(strippedHtml('<p data-x="1">Hi <span class="err">down</span>\n</p><script>x()</script>', { neverShown: ['.err'] }), '<p>Hi </p>');
});

test('each removal can be turned off, down to keeping the page as the origin sent it', () => {
	const root = parseHtml(page, { comments: true });
	stripPage(root, { scripts: false, styles: false, resourceHints: false, scriptAttributes: false, browserMeta: false, decorativeSvg: false });
	const html = root.toString();
	for (const kept of ['bot-manager', 'window.analytics', '.x{color', 'site.css', 'app.js', 'CMS component marker', 'data-cmp-id', 'onclick', 'viewport', 'M0 0']) {
		assert.ok(html.includes(kept), kept);
	}
	const partly = parseHtml(page);
	stripPage(partly, { styles: false, resourceHints: false });
	assert.match(partly.toString(), /site\.css.*app\.js/s);
	assert.doesNotMatch(partly.toString(), /bot-manager|data-cmp-id/, 'the rest still goes');
});

test('inserted HTML keeps comments and whitespace when the options say so', () => {
	assert.equal(strippedHtml('<p>a  <!-- keep -->\n b</p>', { comments: false, collapseWhitespace: false }), '<p>a  <!-- keep -->\n b</p>');
	assert.equal(strippedHtml('<p>a  <!-- drop -->\n b</p>'), '<p>a b</p>');
});
