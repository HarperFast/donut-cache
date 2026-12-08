# @harperfast/donut-cache

A [Harper](https://harper.fast) plugin that caches pages once and fills in their changing values on every request.

It works by donut caching. A page that is mostly static but shows a few fast-changing values can't be cached whole for longer than its fastest value allows. Donut caching splits it in two:

- **The shell (the donut).** The page is cached once, with holes where those values go.
- **The values.** Each one is cached on its own and refreshed as often as it actually changes.

Every request fills the holes from the value cache.

```
shell, stored once per page:   <p>Pro costs [slot: prices/{region}] a month.</p>
value, its own cache and TTL:  prices/us = { "pro": { "monthly": 24 } }
response, per request:         <p>Pro costs $24 a month.</p>
```

On Harper, shells and values are rows in tables that cache from the origin themselves. A miss fills its row, and an expired row is served while it refreshes. The request handler runs in the same process as those tables, so filling a page's holes takes local reads rather than calls to another service. A source's refresh policy can be overridden with a table row, over REST, while Harper runs.

Unlike Edge Side Includes, the origin marks nothing. Your application's binders find the holes in the page as the origin serves it, and fill them the way the page's own scripts would.

## When to use it

Many sites write their most important values (prices, rates, dates, stock, store details) with client-side scripts. The server sends a template with a placeholder such as `$--` or a stale authored default, and a script fills it from an API. Readers that don't run those scripts see the placeholder: search and AI crawlers, AI agents fetching a page for a person, link previewers.

| Approach | Trade-off |
| --- | --- |
| Prerender in a headless browser | Works for any page, but heavy, and a value is as old as the render. |
| Render on the server, or Edge Side Includes | Exact, but needs changes at the origin. |
| **donut-cache** | No origin changes. You write a binder per component, mirroring what its script writes. Values refresh on the publisher's schedule, apart from the page. |

**The rule: every value served must be correct and intended.**

- **Correct:** current, and the right item.
- **Intended:** the page shows it to a first-time visitor once its scripts run.

A value that fails either test is withheld with its sentence or component. It is never guessed. [DESIGN.md](DESIGN.md) has the rules and the reasons for them.

## How it works

```
client → CDN (chooses what to route) → Harper <path>/<page path> → on a miss: origin
```

1. **Shell.** On a miss, Harper fetches the page from the origin. Your binders find the elements the page's scripts fill. Harper strips what the readers don't use, and stores the page as fixed segments and slots (`PageShell`).
2. **Values.** Each slot names a source and a key, such as `prices` and `{region}`. A scheduled source keeps one row per key (`SourceSnapshot`). Each row refreshes under the source's policy: every N seconds, or daily at the publisher's time. A pushed source's rows are written by a feed instead (`PushedRecord`), and the plugin never fetches them.
3. **Per request.** Harper resolves each slot's key; request parameters such as `?region=ca` choose it. It reads the values, renders each slot through its binder, and compresses the body once per content version.

The filled page is one output. Your app can add others at their own paths, such as a JSON feed of the same values, and its own code can read and push values under the same rules.

Requests are never throttled. Only misses, due refreshes and per-request sources reach the origin.

## Quick start

Requires Node 24 and Harper 5.4.3 or later.

**1. Install** from the GitHub repo, pinned to a tag or commit:

```bash
npm install github:HarperFast/donut-cache#<tag or commit>
```

**2. List the plugin** in your application's `config.yaml`:

```yaml
rest: true

'@harperfast/donut-cache':
  package: '@harperfast/donut-cache'
  appModule: src/shell.ts       # exports shellApp
  path: /bot                    # where your CDN sends the requests to serve
  originHosts: [www.example.com]
  appOptions:
    apiOrigin: https://www.example.com
```

**3. Set the two secrets** in Harper's environment:
- `EDGE_TOKEN`: the shared secret your CDN sends with every request.
- `ORIGIN_IDENTITY_VALUE`: the value Harper sends to the origin so the CDN lets its fetches through.

**4. Write the app module.** This one fills each `.plan-price` element with a price from a JSON API, keyed by region:

```ts
import { escapeHtml, renderElementHtml, type ShellAppExport } from '@harperfast/donut-cache';

interface Prices {
	plans: Record<string, { monthly: number }>;
}

const isPrices = (value: unknown): value is Prices => typeof (value as Prices | null)?.plans === 'object';

export const shellApp: ShellAppExport = ({ options }) => ({
	binders: [
		{
			id: 'planPrice',
			source: 'prices',
			// Once per stored page, on the page as the origin sent it.
			find: (root) =>
				root.querySelectorAll('.plan-price[data-plan]').map((element) => ({
					element,
					binder: 'planPrice',
					source: 'prices',
					key: '{region}',
					params: { plan: element.getAttribute('data-plan') ?? '' },
				})),
			// Once per content version. Without data, render the withheld form: here, nothing.
			render: (slot, data) => {
				const monthly = isPrices(data) ? data.plans[String(slot.params.plan)]?.monthly : undefined;
				return monthly === undefined ? '' : renderElementHtml(slot.tag, slot.attributes, escapeHtml(`$${monthly}`));
			},
		},
	],
	sources: [
		{
			id: 'prices',
			defaultPolicy: { mode: 'scheduled', ttlSeconds: 3600 },
			async fetch(keys, request) {
				const found = new Map<string, unknown>();
				for (const region of keys) {
					const answer = await request.json(`${String(options.apiOrigin)}/api/prices.json?region=${region}`);
					if (isPrices(answer)) found.set(region, answer);
				}
				return found;
			},
		},
	],
	params: [
		{
			name: 'region',
			read: (query) => (['us', 'ca'].includes(query.get('region') ?? '') ? query.get('region') : null),
			default: 'us',
		},
	],
	templateCode: { files: [new URL('./shell.ts', import.meta.url)] },
});
```

**5. Request a page** the way your CDN would:

```bash
curl -H "x-harper-token: $EDGE_TOKEN" -H 'x-forwarded-host: www.example.com' \
  'https://<harper host>:9926/bot/plans.html?region=ca'
```

[example/](example/) is a complete application with a fixture site: five binders, a scheduled and a pushed source, two request parameters, a JSON-LD check and a JSON output. `npm run example` runs it in Harper.

## Your application

`appModule` exports `shellApp`: the app definition, or a function, possibly async, that receives `{ options }` (the `appOptions` mapping) and returns it.

| Field | What it is |
| --- | --- |
| `binders` | One per component the page's scripts fill. Required. |
| `sources` | Where the values come from, and how often they refresh. Required. |
| `params` | Query parameters that choose values. |
| `strip` | What the stored page keeps of the origin's HTML. |
| `classify` | Your own client classifier, for metrics. |
| `metricPage` | Your own page label for metrics, up to 256 printable ASCII characters. |
| `placeholders` | Extra patterns of text written only while a value is missing. |
| `isUnfilled` | Your own check of each rendered slot, for what the built-in checks don't read, such as JSON-LD. |
| `isNotFound` | Recognizes a 200 page that is really the site's not-found page. |
| `outputs` | Further responses built from the same pages and values, each at its own path. |
| `templateCode` | The code and values that build templates, for the build id. Required. |

The plugin checks the definition at startup and refuses to load when:

- a binder names an undefined source;
- an id is duplicated;
- a source id contains `:`;
- a scheduled or per-request source has no `fetch`;
- a scheduled source has neither `ttlSeconds` nor `refreshAt`;
- a pushed source has no `ttlSeconds`;
- an output's name is duplicated, or its path overlaps `path` or another output's;
- a parameter name is not an identifier;
- a `templateCode` file is missing.

### Binders

A binder mirrors one component of the page's scripts:

```ts
interface Binder {
	id: string;
	source: string;
	find(root: HTMLElement, pageUrl: string): FoundSlot[];
	render(slot: SlotSpec, data: unknown, key: string, request: ParamValues): string | null;
	divergence?(slot: SlotSpec, data: unknown): SiteDivergence | null;
}
```

**`find`** runs once, when a page is stored, on the unstripped page, so it can read `data-*` attributes. Each element it returns becomes a slot that replaces the whole element, because scripts change attributes as well as text. A found slot carries:

- `key`: the source key it needs. It may name request parameters, as in `cd:{zipcode}`.
- `params`: values copied from the page. A `default_<name>` entry is the page's own default for parameter `<name>`.
- `reads` (optional): the request parameters `render` uses beyond its key.

Two claims can overlap. The last binder to claim an element wins, as on the site, and a claim inside another claimed element is dropped.

**`render`** runs once per content version:

- `data` is `undefined` when there is no usable data: the source is off, the value is missing, or it is too old. Return the component's withheld form then: its authored copy without values, placeholders or stale defaults. Drop the value's sentence rather than leave a gap.
- `request` holds only the parameters the slot declared in `reads`.
- Returning `null` keeps the origin's markup.

**`divergence`** (optional) reports a value the site's own script would show wrongly. `render` must withhold such a value; this hook only reports it, once per page version, as a log line and the `donut-site-divergence` metric.

Helpers:

- `parseHtml`, `stripPage`, `strippedHtml` (strip HTML you insert, with the same options), `collapseWhitespace`;
- `escapeHtml`, `renderElement`, `renderElementHtml`, `renderVoidElement`;
- `buildTemplate`, `resolvePageData`, `renderPage`, to test binders the way the plugin runs them.

### Sources

```ts
interface SourceDefinition {
	id: string;
	defaultPolicy: { mode: 'scheduled' | 'perRequest' | 'pushed' | 'off' | 'local'; ttlSeconds?; refreshAt?; retryUnchanged?; staleSeconds?; timeZone? };
	fetch?(keys: string[], request: SourceRequest): Promise<Map<string, unknown>>;
	isCurrent?(data: unknown, now: number, policy: SourcePolicy): boolean;
}
```

**`fetch`** answers the keys it has data for. Leave out a key whose answer is empty or malformed, so the last good data stands in. Reject only when the whole fetch failed. The `scheduled` and `perRequest` modes need it; a source that is only pushed or local has none.

The `request` argument carries:

- **`json(url, { form?, htmlEscaped? })` and `request(url, accept, form?)`.** These are the plugin's HTTP client for this fetch. They send Harper's identity header and user agent, and fetch only `https` URLs on `originHosts` or `sourceHosts`, so the identity header reaches no other host. Use them rather than `fetch`.
- **`live`.** True when a request is waiting on a `perRequest` fetch, which then gets one attempt within `origin.liveTimeoutMs`. A scheduled fetch gets `origin.timeoutMs` with `origin.retries`.
- **`now` and `policy`.**

**`isCurrent`** returns false for data the publisher has not yet updated for the policy's latest daily time. With `retryUnchanged`, such data is served and checked again every `sources.retrySeconds`, for up to `sources.retryWindowSeconds`. Helpers: `lastDailyTime`, `nextDailyTime`, `localDate`.

| Mode | Behavior |
| --- | --- |
| `scheduled` | One `SourceSnapshot` row per key, refetched `ttlSeconds` after each fetch or daily at `refreshAt`. A failed refresh serves the last good row until `staleSeconds` past its due refresh; after that, its values are withheld. |
| `perRequest` | Fetched on every request. Simultaneous requests for the same keys share one call. Nothing is stored. |
| `pushed` | Never fetched: a feed pushes one `PushedRecord` row per key. A value is good until its `validUntil`, else for `ttlSeconds` after it was observed, and is withheld `staleSeconds` after that. See [Pushed values](#pushed-values). |
| `off` | Never fetched; its slots render their withheld form. A pushed source keeps taking pushes while off. |
| `local` | Never fetched; the slot needs only its resolved key, such as the request's ZIP code. |

A source's policy is built in three layers, each over the one before:

1. its `defaultPolicy`;
2. `sources.policies.<id>` in `config.yaml`;
3. a `SourcePolicy` row, at runtime.

Unset fields take the plugin defaults: `ttlSeconds` 0, no `refreshAt`, `retryUnchanged` false, `staleSeconds` from `sources.staleSeconds`, `timeZone` from `timeZone`.

### Pushed values

A pushed source's values come from a feed: a webhook, a message subscriber, a job. Push them through `POST /admin/push` (super user), or from your own code with `shellState().push(source, records)`:

```json
{ "source": "notices", "records": [
  { "key": "ca", "data": { "text": "Stores close at 17:00 on Friday." }, "observedAt": "2026-12-04T15:00:00Z" },
  { "key": "us", "data": { "text": null }, "validUntil": 1796500000000 }
] }
```

- **`data`** is any JSON value. `null` withdraws a value: its slots render their withheld form until a value is pushed again. To say there is nothing to show, push a value your binder reads that way, such as `{ "text": null }` above, so the slot isn't reported as withheld.
- **`observedAt`** (epoch milliseconds or an ISO time; default now) is when the feed saw the value. An older observation never replaces a newer one, so a feed may retry or deliver out of order. That holds on the node that takes the push; across nodes, replication keeps the later write. A time more than 5 minutes ahead is refused.
- **`validUntil`** (optional) is when the value stops being good. Without it, a value is good for the source's `ttlSeconds`.
- A push carries 1 to 1000 records, each key up to 512 characters and each value up to 1 MiB. Every record is checked before any is stored, so a malformed push stores nothing. The answer lists the keys `stored`, and those `skipped` as older than what is stored.
- A source in `scheduled`, `perRequest` or `local` mode refuses pushes with 409.

### Request parameters

```ts
interface RequestParam {
	name: string;
	read(query: URLSearchParams): string | null;
	default?: string;
	version?(value: string | null): string;
}
```

Query parameters the page's scripts read to choose values. They never reach the page fetch or its cache key.

- **`read`** returns the value the site would accept, or null. Values become part of stored rows' keys and source requests, so accept only what the site accepts; each distinct value can cost a row and a source call. The plugin also drops values over 256 characters, and values containing control characters or braces.
- **Key resolution.** `{name}` in a slot key takes the request's value, else the slot's `default_<name>`, else `default`.
- **`version`** applies to parameters a slot `reads`. It says what `render` can tell apart, and the content version carries it rather than the raw value. A promo banner that only knows whether a promo is present returns `value ? 'yes' : 'no'`, so every promo URL shares one rendered and compressed copy. The default is the value itself.

### Stripping

`strip` says what the stored page keeps of the origin's HTML. Every removal defaults to `true`: the default output is for readers that run no scripts and apply no CSS.

| Option | Removes |
| --- | --- |
| `scripts` | `<script>` elements, except JSON-LD |
| `styles` | `<style>` elements and stylesheet links |
| `resourceHints` | preload, prefetch, modulepreload, preconnect and dns-prefetch links |
| `scriptAttributes` | `data-*` and `on*` attributes; binders read them before stripping, so slots never need them |
| `browserMeta` | viewport, template and google-site-verification meta tags |
| `decorativeSvg` | SVGs with no accessible name |
| `comments` | HTML comments |
| `collapseWhitespace` | collapses each whitespace run to one space, outside `<pre>`, `<textarea>` and `<script>` |
| `neverShown` (list) | blocks no visitor sees with the page as loaded, by CSS selector: hidden keyword lists, error and service-down messages. A reader applying no CSS would read them as text. |

With every removal off, the stored page keeps all of the origin's markup except the slots. That is the shape for readers who run the page's scripts. Binders then decide how a slot renders for them, for example returning `null` from `render` to leave the origin's markup for the scripts to fill.

### Clients

Who a request is from feeds metrics and the `x-harper-client-category` header, nothing else. It is never part of the cache key, and never changes what a page shows.

- **Default.** The name is the `clients.nameHeader` value, or `unknown`. The category is the first `clients.categories` rule that matches the name, then the user agent; else `other`.
- **Default rules** (`AI_AGENT_CATEGORIES`):
  - `live`: fetches made while a person waits (ChatGPT-User, Claude-User, Perplexity-User…);
  - `search`: AI search indexers (OAI-SearchBot, PerplexityBot, Amazonbot…);
  - `training`: training crawlers (GPTBot, ClaudeBot, CCBot…).
- **`classify(request, fallback)`.** Your own classifier, for a CDN that sends its verdict in its own header. It reads headers through `request.header(name)` and returns `{ name, category }`, plus an optional `device` (such as `mobile` or `desktop`) for the `donut-response-by-device` metric; there is no built-in device detection. A classifier that throws, or returns a label that isn't 1 to 64 printable characters, leaves the default in place; an unusable `device` counts as `unknown`. `categoryOf(rules, ...names)` applies a rule list to names your classifier extracts.

```ts
// A CDN that sends "x-bot-verdict: amazonbot; category=Search Engine"
const edgeVerdict: ClassifyClient = (request, fallback) => {
	const match = /^([^;]+);\s*category=(.+)$/.exec(request.header('x-bot-verdict') ?? '');
	return match ? { name: match[1].trim(), category: match[2].trim() } : fallback;
};
```

### Placeholders and not-found pages

**`placeholders`** adds patterns for text the site writes only while a value is missing, such as an unfilled `!currentDate`. A rendered slot that still carries one is replaced by its withheld form, and the event is logged and counted. The plugin always catches `NaN`, `undefined`, `null`, `Invalid Date`, and a `$` or `%` with no number.

These checks read only text a reader sees: never the contents of `<script>` or `<style>` elements. Embedded data, such as a JSON-LD block a binder fills with current prices, is yours to check with **`isUnfilled(html, slot)`**. It runs on each rendered slot after the built-in checks. Returning true, or throwing, gets the slot its withheld form, as a placeholder does. [example/src/jsonLd.ts](example/src/jsonLd.ts) parses each JSON-LD block and requires every offer to carry a price.

**`isNotFound(html, url)`** marks a 200 page that is really the site's not-found page. It is stored as a 404. `canonicalLinkMatches(html, pattern)` tests the page's canonical link.

### Outputs

An output is another response built from the same pages and values: a JSON feed, a page in another format.

```ts
interface OutputDefinition {
	name: string;
	path: string; // such as /offers; may not overlap `path` or another output's
	contentType: string;
	render(context: OutputContext): string | Promise<string>;
}

interface OutputContext {
	url: string; // the origin URL the request names: the forwarded host and the path below the output's path
	client: ClientClass;
	param(name: string): string | null; // a declared request parameter, as read
	values(source: string, keys: readonly string[]): Promise<Map<string, unknown>>;
	page(url?: string): Promise<StatePage>; // a page filled as it is served; default context.url
}
```

An output is served under the same request contract as pages, compressed and cached per content version, with the same validators. Its content version covers its name, the request's URL and everything `render` read through the context, `client` included, so **`render` must depend on nothing else**. A shared cache in front of Harper doesn't know the client class, so an output that renders by `client` needs `cacheControl` left at `no-store` or the edge keying on the headers it classifies by. A withheld value is absent from the map `values` returns, and its source is named in `x-harper-withheld`. An error with a 4xx `statusCode` is answered with that status and message; any other is logged and answered 500.

```ts
// GET /offers?region=ca
export const offersOutput: OutputDefinition = {
	name: 'offers',
	path: '/offers',
	contentType: 'application/json; charset=utf-8',
	async render(context) {
		const region = context.param('region') ?? 'us';
		const prices = (await context.values('prices', [region])).get(region);
		return JSON.stringify({ region, prices: prices ?? null });
	},
};
```

### Reading and pushing from your own code

`shellState()` gives your application's own resources and jobs the plugin's pages and values, under the same rules: each source is read through its current policy, and a value past its limits is withheld. It throws until the plugin has started on the worker.

| Method | Returns |
| --- | --- |
| `values(source, keys)` | `{ values, withheld, versions }`. A local or off source has no values. |
| `page(url, request?)` | `{ status, location, html, withheld, version }`: the page filled as it is served, for the request parameters given. `html` is null unless `status` is 200. |
| `push(source, records)` | As `POST /admin/push`. |

`createShellState(runtime)` does the same for a `ShellRuntime` you build in tests.

### Template code

`templateCode.files` lists the binders and whatever their `find` depends on, as files or directories. `templateCode.values` lists values binders copy into slots from outside the page, such as a default ZIP code.

A stored page records a hash of these, the plugin's own template code and the stripping options. A page stored under a different hash is refetched on its next request, so a deploy never serves templates from old binders. A deploy that touches none of it costs the origin no fetches.

## Configuration

Settings go under the plugin's key in your application's `config.yaml`. Defaults shown:

```yaml
'@harperfast/donut-cache':
  package: '@harperfast/donut-cache'
  appModule: src/shell.ts          # required: exports shellApp
  appOptions: {}                   # passed to shellApp; your app validates them
  path: /bot                       # required: where the CDN sends the requests this plugin serves
  originHosts: [www.example.com]   # required: hosts pages are fetched from, host or host:port
  sourceHosts: []                  # further hosts sources may call
  queryAllowlist: []               # query parameters kept in the page's key and origin fetch
  cacheControl: no-store           # Cache-Control on page responses
  validators: false                # weak ETag (the content version); a matching If-None-Match gets 304
  timeZone: UTC                    # the zone daily refresh times are read in
  compressedBodyEntries: 2000      # compressed bodies kept per worker
  edge:
    tokenHeader: x-harper-token    # the CDN's shared secret arrives in this header
    tokenEnv: EDGE_TOKEN           # environment variable holding that secret
    forwardedHostHeader: x-forwarded-host
  clients:                         # who a request is from, for metrics only
    nameHeader: x-harper-client    # the CDN's name for the client
    categories:                    # replaces the default AI-agent rules when given (this entry shows the format);
      - { category: search, match: 'Googlebot|bingbot' } # match: case-insensitive regex, name then user agent
  origin:
    identityHeader: x-harper-origin-fetch   # Harper's identity on every origin request
    identityEnv: ORIGIN_IDENTITY_VALUE      # environment variable holding its value
    userAgent: HarperDonutCache/0.1
    timeoutMs: 5000                # per attempt, page and scheduled source fetches
    retries: 2
    liveTimeoutMs: 2000            # the one attempt a per-request source gets while a request waits
  pages:
    refreshSeconds: 86400          # how often a page outside any group is refetched
    notFoundRefreshSeconds: 3600   # how long a gone page is stored before it is checked again
    refreshConcurrency: 4          # pages a group's daily refresh refetches at once
    groups:                        # see Page groups; the first match wins (these entries show the format)
      - { name: rates, match: '^/rates/', refreshSeconds: 3600 }
      - { name: news, match: '^/news/', refreshAt: '10:00', timeZone: America/Chicago }
      - { name: live, match: '^/live/', originMaxAge: { min: 300, max: 86400 } }
  sources:
    retrySeconds: 300              # spacing of retries: late daily data, failed scheduled refreshes
    retryWindowSeconds: 7200       # how long after a daily time late data is retried
    staleSeconds: 900              # default: how long past its due refresh data may stand in
    refreshCheckSeconds: 60        # how often the daily refresh job looks for due rows
    backgroundRefresh: true        # false: the job never reaches the origin; see Background refresh
    policies:                      # per source, over its own default: mode, ttlSeconds, refreshAt,
      prices: { refreshAt: '09:00' } # retryUnchanged, staleSeconds, timeZone
```

`pages.groups` and `clients.categories` show the format: by default there are no page groups, and the AI-agent rules apply.

**Secrets.** The two secrets come only from the environment, through the variables `edge.tokenEnv` and `origin.identityEnv` name. A `token` or `identityValue` key in the file is refused at startup. Without either secret, the plugin fails to load on that worker rather than serve pages without its checks.

**Live changes.** Edits to `config.yaml` apply without a restart, except `path`, `appModule` and `appOptions`. An edit that fails validation is logged, and the running settings stay.

**Header logging.** Keep Harper's HTTP header logging off in production. Harper redacts only `authorization`, `cookie` and `proxy-authorization`, so header logging would record the CDN token and the identity value.

### Page groups

`pages.groups` gives groups of pages their own refresh. Each group's `match` is a regular expression tested against the page's path and allowlisted query; the first group that matches wins, and a page in no group refreshes every `pages.refreshSeconds`.

| Field | What it does |
| --- | --- |
| `refreshSeconds` | Refetch the group's pages this long after each fetch. |
| `refreshAt` (`HH:MM`) | Refetch them daily at this time, in the group's `timeZone` or the global one. The background job refetches the group's stored pages at that time, `pages.refreshConcurrency` at a time, and each keeps being served until its refetch replaces it. |
| `originMaxAge` (`{ min, max }`) | Use the origin's `Cache-Control` (`s-maxage`, else `max-age`) clamped to these bounds, but never past the group's `refreshAt`; `no-store`, `no-cache` and `private` count as the min. When the origin sends none, `refreshAt` or `refreshSeconds` applies. Origins often set max-age for browsers rather than for how often a page changes, so set the bounds you can live with. |

A group takes `refreshSeconds` or `refreshAt`, not both.

## Endpoints

| Endpoint | Who | What it does |
| --- | --- | --- |
| `GET`/`HEAD <path>/<page path>` | the CDN | The page at `https://<forwarded host>/<page path>`, with values filled in. |
| `GET`/`HEAD <output path>/<page path>` | the CDN | An app output; see [Outputs](#outputs). |
| `POST /admin/push` | super user | Stores a feed's values for a pushed source; see [Pushed values](#pushed-values). Answers `{ "stored", "skipped" }`. |
| `POST /admin/purge` | super user | Pages: `{ "url": "https://…" }` stops serving that page and refetches it now. `{ "group": "<name>" }` or `{ "prefix": "https://…/rates/" }` stops serving every stored page in the group or under the prefix, and leaves each to its next request. Values: `{ "source": "<id>" }` refetches the source's stored rows now, and `{ "source": "<id>", "key": "<key>" }` one row; requests keep the current values meanwhile. `{ "all": true }` does both for everything, leaving pages to their next request. Answers `{ "pages", "snapshots" }`; `snapshots` counts only refetches that succeeded. |
| `/SourcePolicy/<source>` | super user | Overrides a source's policy at runtime (`PUT`, `DELETE`). Fields: `mode`, `ttlSeconds`, `refreshAt` (`HH:MM`), `retryUnchanged`, `staleSeconds`. Unset fields keep the default. A malformed field is ignored with a warning, as is an override that would leave the source unable to run: scheduled with neither `ttlSeconds` nor `refreshAt`, pushed without `ttlSeconds`, or a fetching mode for a source without `fetch`. |

```bash
curl -u admin -X PUT -H 'content-type: application/json' -d '{"mode":"off"}' https://<harper host>:9926/SourcePolicy/prices
```

The request contract for pages and outputs, checked before anything is fetched:

- A request that carries `origin.identityHeader` has already passed through Harper. It gets 508, which stops loops.
- The CDN sends `edge.tokenHeader`, compared in constant time; without a match the answer is 403.
- Only `GET` and `HEAD` are served; anything else gets 405.
- `edge.forwardedHostHeader` must name a host on `originHosts`.

## Response headers

| Header | Meaning |
| --- | --- |
| `x-cache` | `HIT`: the page was already stored. `MISS`: fetched from the origin for this request. |
| `x-harper-page-kind` | The page's most dynamic source: `static` (none), `scheduled` (stored values), `pushed` (pushed values) or `perRequest` (a value fetched for this request). |
| `x-harper-output` | On an output's response: the output's name. |
| `x-harper-client-category` | The client's category; see [Clients](#clients). |
| `x-harper-withheld` | Sources whose values were left out because they were missing, couldn't be loaded or were too old. |
| `x-harper-page-age` | Seconds since the page was fetched from the origin. |
| `server-timing` | `origin` (page fetch on a miss), `data` (resolving values), `harper` (total). |
| `etag` | With `validators: true` only: `W/"<content version>"`. |

By default, responses carry no ETag, Last-Modified or Age, and conditional requests get the full page. DESIGN.md explains why.

## Metrics

Recorded through Harper's analytics. Each distinct set of dimensions is its own series, so every dimension takes a fixed set of values: a page is counted by its label, never by whatever path was requested, and a client by its classified name, never its raw user agent.

**Page label.** `metricPage(url)` in your app, given the page's origin URL, returns its label, such as a page type, a section, or the page's path when it is on a fixed list you keep. Without it, the label is the page's [group](#page-groups) name, else `other`. A hook that throws, or a label that isn't 1 to 256 printable ASCII characters, counts as `other`. Client names, categories and devices stay at 64.

| Metric | Value | Dimensions |
| --- | --- | --- |
| `donut-response` | ms in Harper | page label, client name, HIT/MISS/ERROR |
| `donut-response-by-device` | ms in Harper | page label, device, HIT/MISS/ERROR; only when `classify` gives a device |
| `donut-origin` | ms fetching the page from the origin, retries included | page label, the origin's status, or `timeout` or `error` when no complete answer arrived |
| `donut-response-by-category` | ms in Harper | client category, page kind, HIT/MISS/ERROR |
| `donut-data` | ms resolving values | page kind, client name |
| `donut-source-withheld` | count | source, client name |
| `donut-site-divergence` | count | the component whose site value was withheld |
| `donut-conditional-request` | count | client name, the conditional header it sent |
| `donut-rendered-placeholder` | count | the binder whose output still had a placeholder |
| `donut-output` | ms in Harper | output name, client name, status |

Report fully cached pages (`static`, `scheduled`, `pushed`) and `perRequest` pages separately, from the page kind in `donut-response-by-category` or `donut-data`. Their response times differ by design, so an average of the two describes neither.

## Logs

Warnings:

- a withheld value: `Withheld <source> <key> on <url>: <reason>`, once per page version;
- a value the site would show wrongly: `Withheld <component> on <url>: the site would show …, intended …`, once per page version;
- a binder output that still had a placeholder: `Withheld <binder> on <url>: it rendered a placeholder`, once per page version;
- a failed origin page fetch, once per request;
- a failed scheduled refresh;
- an ignored `SourcePolicy` field.

A failed output render is logged as an error. Refreshes at a daily time are logged at info.

## Background refresh

On each node's first worker, a job checks every `sources.refreshCheckSeconds`. Sources and page groups with a daily `refreshAt` are refetched when due, without waiting for a request. Everything else refreshes when a request finds it due, while the stored copy is served. Set `sources.backgroundRefresh: false` to keep the job from reaching the origin, for instance before the CDN sends any traffic: daily times then apply only when a request finds data due, as for everything else. A change applies from the job's next run; a run already under way finishes.

## Operations

| Situation | Action |
| --- | --- |
| A page changed on the site | `POST /admin/purge {"url": …}` |
| A section of the site changed | `POST /admin/purge {"group": …}` or `{"prefix": …}` |
| One value is wrong, such as one region's prices | `POST /admin/purge {"source": …, "key": …}` |
| A publisher posted new data outside its schedule | `POST /admin/purge {"source": …}` |
| A pushed value is wrong | Push the right one, or `null` to withdraw it. |
| A source misbehaves | `PUT /SourcePolicy/<source> {"mode":"off"}`. Its values are withheld, and the rest of each page is still served. |
| After a deploy | Pages stored by other template code are refetched on their next request. Other code changes cost the origin no fetches. |

## Installation notes

- **JavaScript is built on install.** The package ships compiled JavaScript and type declarations in `dist/`. npm builds them with the `prepare` script, both when it installs from git (installing the dev dependencies to do so) and on `npm pack`. So your tests import the package with plain Node, and Harper loads it with any module loader.
- **Harper is an optional peer dependency.** The Harper that runs your application provides `harper` to its components, so npm doesn't install a second copy (with its native modules) beside it. Keep `harper` in your application's devDependencies for types and tests, as usual.
- **Let install scripts run.** Harper's `deploy_component` installs without running scripts unless it is given `install_allow_scripts: true`. Without it, a git install of donut-cache never runs `prepare`, so `dist/` is missing.
- **Install a real copy.** Install the plugin inside your application, which a git or tarball install does. With Harper's default `applications.allowedDirectory: app`, a plugin linked from outside the application (`npm link`, or `file:` to a folder) cannot load your app module.

## Develop

```bash
npm install          # also builds dist/ (prepare)
npm test             # unit tests and the example end to end, in process, from src/
npm run typecheck    # strict tsc; npm test doesn't type-check
npm run build        # dist/: JavaScript and .d.ts
npm run example      # the example in real Harper, from the packed tarball, against a local https origin
```

`src/` is the source of truth, and tests run it directly. The `exports` condition `donut-cache-source` points the package's own name at `src/index.ts`. `npm test` passes it to Node and `tsconfig.json` to TypeScript, so the example app imports the source too; everything else gets `dist/`.

`npm run example` packs the plugin, which builds `dist/`, and installs the tarball into `example/.live/app`. It starts Harper on port 9946 with its own root and home under `example/.live`, so any Harper already installed on the machine is left alone. The fixture origin runs at `https://localhost:8443`. The script then checks:

- that plain Node imports the installed package;
- the served pages, the pushed notice and the JSON-LD check;
- the offers output;
- a source policy override;
- push and purge.

Add `-- --keep` to leave Harper and the origin running.

## Contributing and license

See [CONTRIBUTING.md](https://github.com/HarperFast/donut-cache/blob/main/CONTRIBUTING.md). Report security issues as [SECURITY.md](https://github.com/HarperFast/donut-cache/blob/main/SECURITY.md) describes. Licensed under the [Apache License 2.0](LICENSE).
