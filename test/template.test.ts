import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTemplate, renderTemplate, type Binder } from '../src/template.ts';

const claiming = (id: string, selector: string): Binder => ({
	id,
	source: id,
	find: (root) => root.querySelectorAll(selector).map((element) => ({ element, binder: id, source: id, key: 'k', params: {} })),
	render: () => '',
});

test('a claim inside another claimed element is dropped; the outer slot keeps it', () => {
	const html = '<body><div class="table"><span class="date">!currentDate</span><span class="rate">7%</span></div></body>';
	const template = buildTemplate(html, 'https://www.example.com/a.html', [claiming('date', '.date'), claiming('table', '.table')]);
	assert.deepEqual(
		template.slots.map((slot) => slot.binder),
		['table']
	);
	assert.match(template.slots[0].innerHtml, /!currentDate/);
});

test('a slot marker in the page itself cannot shift the slots', () => {
	const html = '<body><p>text \u00010\u0001 more</p><span class="rate">7%</span></body>';
	const template = buildTemplate(html, 'https://www.example.com/a.html', [claiming('rate', '.rate')]);
	assert.equal(template.slots.length, 1);
	assert.equal(renderTemplate(template, () => '<span>8%</span>'), '<body><p>text 0 more</p><span>8%</span></body>');
});

test('a slot keeps the parameters its binder reads, once each and sorted, and only when there are some', () => {
	const reading: Binder = {
		id: 'banner',
		source: 'offers',
		find: (root) => root.querySelectorAll('.banner').map((element) => ({ element, binder: 'banner', source: 'offers', key: 'k', params: {}, reads: ['promo', 'region', 'promo'] })),
		render: () => '',
	};
	const template = buildTemplate('<body><p class="banner">x</p></body>', 'https://www.example.com/a.html', [reading, claiming('rate', '.rate')]);
	assert.deepEqual(template.slots[0].reads, ['promo', 'region']);
	const plain = buildTemplate('<body><span class="rate">7%</span></body>', 'https://www.example.com/a.html', [claiming('rate', '.rate')]);
	assert.equal('reads' in plain.slots[0], false);
});

test("the app's never-shown blocks are stripped from the stored page, after binders have read the page", () => {
	const seen: string[] = [];
	const reader: Binder = {
		id: 'reader',
		source: 'reader',
		find: (root) => (seen.push(root.querySelector('.error')?.text ?? ''), []),
		render: () => '',
	};
	const template = buildTemplate('<body><p>ok</p><div class="error">Service down</div></body>', 'https://www.example.com/a.html', [reader], { neverShown: ['.error'] });
	assert.deepEqual(seen, ['Service down']);
	assert.deepEqual(template.segments, ['<body><p>ok</p></body>']);
});

test('with every removal off, the stored page is the origin page except for its slots', () => {
	const html = '<html><head><script src="/app.js"></script><link rel="stylesheet" href="/s.css"></head>\n<body data-page="x">  <!-- marker --><span class="rate" data-id="1">7%</span></body></html>';
	const keepAll = { scripts: false, styles: false, resourceHints: false, scriptAttributes: false, browserMeta: false, decorativeSvg: false, comments: false, collapseWhitespace: false };
	const template = buildTemplate(html, 'https://www.example.com/a.html', [claiming('rate', '.rate')], keepAll);
	assert.equal(renderTemplate(template, (slot) => slot.fallbackHtml), html);
	assert.deepEqual(template.slots[0].attributes, [['class', 'rate'], ['data-id', '1']]);
});
