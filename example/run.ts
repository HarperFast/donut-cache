// Runs the example application in Harper with the plugin installed from its packed tarball, as an application would
// install it, against the fixture origin at https://localhost:8443; then checks it through real HTTP requests.
//   node example/run.ts          run the checks and stop
//   node example/run.ts --keep   leave Harper and the origin running for manual requests
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtureOrigin } from './fixtureOrigin.ts';

const EXAMPLE = fileURLToPath(new URL('.', import.meta.url));
const PLUGIN = join(EXAMPLE, '..');
const LIVE = join(EXAMPLE, '.live');
const CERTS = join(LIVE, 'certs');
const HTTP_PORT = Number(process.env.EXAMPLE_HTTP_PORT ?? 9946);
const OPERATIONS_PORT = Number(process.env.EXAMPLE_OPERATIONS_PORT ?? 9945);
const ORIGIN_PORT = 8443;
const keep = process.argv.includes('--keep');

const secret = (): string => randomBytes(18).toString('base64url');
const EDGE_TOKEN = secret();
const IDENTITY = secret();
const ADMIN_PASSWORD = secret();

function prepare(): void {
	// Every run installs a fresh Harper: the admin password is taken only at install, and stored pages would turn the
	// first request's MISS into a HIT.
	for (const generated of ['app', 'hdb', 'home']) rmSync(join(LIVE, generated), { recursive: true, force: true });
	mkdirSync(join(LIVE, 'app'), { recursive: true });
	for (const file of readdirSync(LIVE)) if (file.endsWith('.tgz')) rmSync(join(LIVE, file));
	execFileSync('npm', ['pack', '--pack-destination', LIVE, '--silent'], { cwd: PLUGIN, stdio: ['ignore', 'ignore', 'inherit'] });
	const tarball = readdirSync(LIVE).find((file) => file.endsWith('.tgz'));
	if (!tarball) throw new Error('npm pack produced no tarball');
	const app = join(LIVE, 'app');
	cpSync(join(EXAMPLE, 'src'), join(app, 'src'), { recursive: true });
	cpSync(join(EXAMPLE, 'config.yaml'), join(app, 'config.yaml'));
	writeFileSync(
		join(app, 'package.json'),
		JSON.stringify({ name: 'donut-cache-example', private: true, type: 'module', dependencies: { '@harperfast/donut-cache': `file:../${tarball}` } }, null, '\t')
	);
	// harper is the running server, not a dependency to install.
	execFileSync('npm', ['install', '--legacy-peer-deps', '--no-audit', '--no-fund', '--silent'], { cwd: app, stdio: ['ignore', 'ignore', 'inherit'] });
	if (!existsSync(join(CERTS, 'cert.pem'))) {
		mkdirSync(CERTS, { recursive: true });
		execFileSync(
			'openssl',
			['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', join(CERTS, 'key.pem'), '-out', join(CERTS, 'cert.pem')],
			{ stdio: 'ignore' }
		);
	}
}

async function waitForHarper(timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(`http://127.0.0.1:${HTTP_PORT}/bot/plans.html`, { signal: AbortSignal.timeout(2000) });
			await response.body?.cancel();
			if (response.status === 403) return;
		} catch {
			// not listening yet
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	throw new Error(`Harper did not serve /bot within ${timeoutMs / 1000}s; see ${join(LIVE, 'harper.log')}`);
}

const botGet = (path: string, headers: Record<string, string> = {}) =>
	fetch(`http://127.0.0.1:${HTTP_PORT}/bot${path}`, {
		headers: { 'x-harper-token': EDGE_TOKEN, 'x-forwarded-host': `localhost:${ORIGIN_PORT}`, 'x-harper-client': 'ClaudeBot', 'accept-encoding': 'br', ...headers },
	});

const adminAuth = `Basic ${Buffer.from(`admin:${ADMIN_PASSWORD}`).toString('base64')}`;

const adminPost = (path: string, body: unknown, authorization: string | null = adminAuth) =>
	fetch(`http://127.0.0.1:${HTTP_PORT}/admin/${path}`, {
		method: 'POST',
		headers: { ...(authorization ? { authorization } : {}), 'content-type': 'application/json', accept: 'application/json' },
		body: JSON.stringify(body),
	});

const QUEBEC = 'Stores in Quebec close at 17:00 on Friday.';

const failures: string[] = [];
function check(condition: boolean, description: string): void {
	console.log(`${condition ? 'ok  ' : 'FAIL'} ${description}`);
	if (!condition) failures.push(description);
}

// What an application's own tests do: import the installed package with plain Node, which strips no types under
// node_modules, so this passes only if the package ships JavaScript.
function importsWithPlainNode(): boolean {
	const script = "const m = await import('@harperfast/donut-cache'); process.stdout.write([m.renderPage, m.resolvePageData, m.buildTemplate].every((f) => typeof f === 'function') ? 'ok' : 'missing');";
	try {
		return execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: join(LIVE, 'app'), encoding: 'utf8' }) === 'ok';
	} catch {
		return false;
	}
}

async function checks(originRequests: { url: string; identity: string | undefined }[]): Promise<void> {
	check(importsWithPlainNode(), 'the installed package imports with plain Node (compiled JavaScript)');
	const pushed = await adminPost('push', { source: 'notices', records: [{ key: 'us', data: { text: null } }, { key: 'ca', data: { text: QUEBEC } }] });
	const pushText = await pushed.text();
	check(pushed.status === 200 && /"stored":\s*\[\s*"us",\s*"ca"\s*\]/.test(pushText), `POST /admin/push stores both regions' notices (got ${pushed.status} ${pushText})`);
	const first = await botGet('/plans.html');
	const html = await first.text();
	check(first.status === 200, `GET /bot/plans.html answers 200 (got ${first.status})`);
	check(first.headers.get('content-encoding') === 'br', 'compressed with br');
	check(first.headers.get('x-cache') === 'MISS' && first.headers.get('x-harper-page-kind') === 'pushed', `MISS, pushed (got ${first.headers.get('x-cache')}, ${first.headers.get('x-harper-page-kind')})`);
	check(first.headers.get('x-harper-withheld') === null, `nothing withheld (got ${first.headers.get('x-harper-withheld')})`);
	check(first.headers.get('x-harper-client-category') === 'training', `ClaudeBot is classified as training (got ${first.headers.get('x-harper-client-category')})`);
	check(/Basic costs <span class="plan-price">\$9<\/span>/.test(html) && /Pro costs <span class="plan-price">\$24<\/span>/.test(html), 'prices written in');
	check(html.includes('as of December 4, 2026.'), 'price date written in');
	check(/"sku":"basic","price":"9.00","priceCurrency":"USD"/.test(html), 'JSON-LD offers priced');
	check(!/<script(?! type="application\/ld\+json")|data-plan|Prices are unavailable|!priceDate|promo code|region-notice/.test(html), 'scripts but JSON-LD, data-* attributes, the error block, the promo note and the empty notice are gone');
	check(originRequests.length > 0 && originRequests.every((request) => request.identity === IDENTITY), 'every origin request carried the identity header');

	await new Promise((resolve) => setTimeout(resolve, 5));
	const fetchesBefore = originRequests.length;
	const second = await botGet('/plans.html?utm_source=chatgpt.com');
	await second.text();
	check(second.headers.get('x-cache') === 'HIT' && originRequests.length === fetchesBefore, 'second request is a HIT with no origin fetch');

	const canada = await (await botGet('/plans.html?region=ca')).text();
	check(/\$12/.test(canada) && /<p class="price-line">Cancel any time\.<\/p>/.test(canada), 'region=ca: Canadian prices, the diverging Pro price withheld with its sentence');
	check(canada.includes(`<p class="region-notice">${QUEBEC}</p>`), "region=ca: Canada's pushed notice is shown");
	check(/"name":"Example Outfitters plans"\}<\/script>/.test(canada), "region=ca: the JSON-LD the app's check rejects is served without offers");
	const offers = await fetch(`http://127.0.0.1:${HTTP_PORT}/offers?region=ca`, { headers: { 'x-harper-token': EDGE_TOKEN, 'x-forwarded-host': `localhost:${ORIGIN_PORT}` } });
	const offersText = await offers.text();
	check(
		offers.status === 200 && offers.headers.get('content-type') === 'application/json; charset=utf-8' && /"plan":"basic","monthly":12,"currency":"CAD"/.test(offersText),
		`GET /offers?region=ca answers the region's offers as JSON (got ${offers.status} ${offersText})`
	);
	await adminPost('push', { source: 'notices', records: [{ key: 'ca', data: { text: 'Open Friday as usual.' } }] });
	check((await (await botGet('/plans.html?region=ca')).text()).includes('<p class="region-notice">Open Friday as usual.</p>'), 'a newer pushed notice is served on the next request');
	const promo = await (await botGet('/plans.html?promo=SPRING')).text();
	check(promo.includes('<p class="promo-note">Your promo code is applied at checkout.</p>'), 'promo=SPRING shows the promo note');
	check((await botGet('/plans.html', { 'x-harper-token': 'wrong' })).status === 403, 'a wrong edge token gets 403');
	check((await botGet('/no-such-page.html')).status === 404, "the site's 200 not-found page is served as 404");

	const off = await fetch(`http://127.0.0.1:${HTTP_PORT}/SourcePolicy/prices`, {
		method: 'PUT',
		headers: { authorization: adminAuth, 'content-type': 'application/json' },
		body: JSON.stringify({ id: 'prices', mode: 'off' }),
	});
	check(off.status >= 200 && off.status < 300, `PUT /SourcePolicy/prices {"mode":"off"} (got ${off.status})`);
	const withheld = await botGet('/plans.html');
	const withheldHtml = await withheld.text();
	check(withheld.headers.get('x-harper-page-kind') === 'pushed' && !withheldHtml.includes('$'), 'with prices off, the page is served without prices');
	await fetch(`http://127.0.0.1:${HTTP_PORT}/SourcePolicy/prices`, { method: 'DELETE', headers: { authorization: adminAuth } });

	const purged = await adminPost('purge', { source: 'prices' });
	const purgeText = await purged.text();
	check(purged.status === 200 && /"snapshots":\s*2/.test(purgeText), `POST /admin/purge {"source":"prices"} refetches both regions (got ${purged.status} ${purgeText})`);
	const group = await adminPost('purge', { group: 'plans' });
	const groupText = await group.text();
	check(group.status === 200 && /"pages":\s*1\b/.test(groupText), `POST /admin/purge {"group":"plans"} stops serving the group's page (got ${group.status} ${groupText})`);
	const afterGroupPurge = await botGet('/plans.html');
	await afterGroupPurge.text();
	check(afterGroupPurge.headers.get('x-cache') === 'MISS', `the purged page is refetched on its next request (got ${afterGroupPurge.headers.get('x-cache')})`);
	for (const [path, body] of [['purge', { all: true }], ['push', { source: 'notices', records: [{ key: 'us', data: null }] }]] as const) {
		const anonymous = await adminPost(path, body, null);
		await anonymous.text();
		check(anonymous.status === 401 || anonymous.status === 403, `${path} without credentials is refused (got ${anonymous.status})`);
	}
}

async function main(): Promise<void> {
	prepare();
	const origin = await startFixtureOrigin(ORIGIN_PORT, join(CERTS, 'cert.pem'), join(CERTS, 'key.pem'), 'x-harper-origin-fetch');
	const harperConfig = {
		http: { port: HTTP_PORT, securePort: null },
		operationsApi: { network: { port: OPERATIONS_PORT, securePort: null } },
		mqtt: { network: { port: null, securePort: null } },
		threads: { count: 1, debug: false },
		logging: { level: 'info', stdStreams: true },
		localStudio: { enabled: false },
	};
	const harper = spawn(process.execPath, [join(PLUGIN, 'node_modules', 'harper', 'dist', 'bin', 'harper.js'), 'dev', join(LIVE, 'app')], {
		env: {
			...process.env,
			// Its own home, so Harper installs into ROOTPATH and writes its boot file there, leaving any other local
			// Harper's (~/.harperdb) alone.
			HOME: join(LIVE, 'home'),
			ROOTPATH: join(LIVE, 'hdb'),
			HDB_ADMIN_USERNAME: 'admin',
			HDB_ADMIN_PASSWORD: ADMIN_PASSWORD,
			HARPER_SET_CONFIG: JSON.stringify(harperConfig),
			NODE_EXTRA_CA_CERTS: join(CERTS, 'cert.pem'),
			EDGE_TOKEN,
			ORIGIN_IDENTITY_VALUE: IDENTITY,
		},
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	const log: Buffer[] = [];
	harper.stdout.on('data', (chunk: Buffer) => log.push(chunk));
	harper.stderr.on('data', (chunk: Buffer) => log.push(chunk));
	const stop = (): void => {
		harper.kill('SIGTERM');
		origin.server.close();
		writeFileSync(join(LIVE, 'harper.log'), Buffer.concat(log));
	};
	try {
		await waitForHarper(120_000);
		await checks(origin.requests);
	} catch (error) {
		failures.push((error as Error).message);
		console.error((error as Error).message);
	}
	if (keep && failures.length === 0) {
		console.log(`\nHarper: http://127.0.0.1:${HTTP_PORT}/bot/plans.html  (x-harper-token: ${EDGE_TOKEN}, x-forwarded-host: localhost:${ORIGIN_PORT})`);
		console.log(`Admin: admin / ${ADMIN_PASSWORD}. Ctrl-C stops both.`);
		process.on('SIGINT', () => (stop(), process.exit(0)));
		return;
	}
	stop();
	console.log(failures.length === 0 ? '\nAll checks passed.' : `\n${failures.length} check(s) failed; Harper's output is in ${join(LIVE, 'harper.log')}`);
	process.exitCode = failures.length === 0 ? 0 : 1;
}

await main();
