import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AI_AGENT_CATEGORIES, categoryOf, classifyClient, type ClassifyClient } from '../src/client.ts';
import { settingsWith } from './support/settings.ts';

const headers = (values: Record<string, string>) => ({ header: (name: string) => values[name] ?? null });

test('the default rules sort AI agents into training, search and live fetches', () => {
	const of = (...names: (string | null | undefined)[]) => categoryOf(AI_AGENT_CATEGORIES, ...names);
	assert.equal(of('GPTBot'), 'training');
	assert.equal(of('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ClaudeBot/1.0; +claudebot@anthropic.com'), 'training');
	assert.equal(of('Mozilla/5.0 (compatible; OAI-SearchBot/1.3; +https://openai.com/searchbot)'), 'search');
	assert.equal(of('Mozilla/5.0 (compatible; PerplexityBot/1.0)'), 'search');
	assert.equal(of('Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)'), 'live');
	assert.equal(of('Claude-User'), 'live');
	assert.equal(of('Applebot-Extended'), 'training');
	assert.equal(of('Applebot/0.1'), 'search');
});

test("the edge's client name is checked first, then the user agent, and the rest are other", () => {
	const of = (...names: (string | null | undefined)[]) => categoryOf(AI_AGENT_CATEGORIES, ...names);
	assert.equal(of('ChatGPT-User', 'Mozilla/5.0 GPTBot'), 'live');
	assert.equal(of('unknown', 'Mozilla/5.0 (compatible; Perplexity-User/1.0)'), 'live');
	assert.equal(of(null, undefined), 'other');
	assert.equal(of('SomeNewAgent/1.0'), 'other');
});

test('by default the name comes from clients.nameHeader and the category from the rules', () => {
	const settings = settingsWith();
	assert.deepEqual(classifyClient(headers({ 'x-harper-client': 'GPTBot' }), settings), { name: 'GPTBot', category: 'training' });
	assert.deepEqual(classifyClient(headers({ 'user-agent': 'Mozilla/5.0 Claude-User' }), settings), { name: 'unknown', category: 'live' });
	assert.deepEqual(classifyClient(headers({}), settings), { name: 'unknown', category: 'other' });
});

test('config rules replace the default ones', () => {
	const settings = settingsWith({
		clients: {
			nameHeader: 'x-edge-client',
			categories: [
				{ category: 'search engine', match: 'googlebot|bingbot' },
				{ category: 'monitor', match: '^uptime' },
			],
		},
	});
	assert.deepEqual(classifyClient(headers({ 'x-edge-client': 'Googlebot' }), settings), { name: 'Googlebot', category: 'search engine' });
	assert.deepEqual(classifyClient(headers({ 'x-edge-client': 'GPTBot' }), settings), { name: 'GPTBot', category: 'other' }, 'the AI-agent rules are gone');
	assert.throws(() => settingsWith({ clients: { categories: [{ category: 'x', match: '(' }] } }), /clients.categories\[0\].match is not a regular expression/);
	assert.throws(() => settingsWith({ clients: { categories: [{ match: 'x' }] } }), /clients.categories\[0\].category must be printable text/);
	assert.throws(() => settingsWith({ clients: { categories: 'x' } }), /clients.categories must be a list/);
});

// A CDN that sends its own verdict: "x-bot-verdict: <name>; category=<category>".
const edgeVerdict: ClassifyClient = (request, fallback) => {
	const match = /^([^;]+);\s*category=(.+)$/.exec(request.header('x-bot-verdict') ?? '');
	return match ? { name: match[1].trim(), category: match[2].trim() } : fallback;
};

test("an app's classify hook replaces the default classification", () => {
	const settings = settingsWith();
	assert.deepEqual(classifyClient(headers({ 'x-bot-verdict': 'amazonbot; category=Search Engine' }), settings, edgeVerdict), {
		name: 'amazonbot',
		category: 'Search Engine',
	});
	assert.deepEqual(classifyClient(headers({ 'x-harper-client': 'GPTBot' }), settings, edgeVerdict), { name: 'GPTBot', category: 'training' }, 'falls back');
});

test('a classifier that fails or returns unusable labels leaves the default in place', () => {
	const settings = settingsWith();
	const request = headers({ 'x-harper-client': 'GPTBot' });
	const fallback = { name: 'GPTBot', category: 'training' };
	assert.deepEqual(
		classifyClient(request, settings, () => {
			throw new Error('bad header');
		}),
		fallback
	);
	assert.deepEqual(classifyClient(request, settings, () => ({ name: 'x'.repeat(65), category: 'a\nb' })), fallback);
	assert.deepEqual(classifyClient(request, settings, () => undefined as never), fallback);
	assert.deepEqual(classifyClient(headers({ 'x-harper-client': 'x'.repeat(65) }), settings), { name: 'unknown', category: 'other' });
});
