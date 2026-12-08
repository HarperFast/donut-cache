# @harperfast/donut-cache: design

The rules every deployment keeps, why each holds, and the code that enforces it. Site-specific rules (which components, which APIs, which defaults) belong in the application's own DESIGN.md.

## The rule that decides every value

**Every value a reader sees must be correct and intended.** A value that fails either test is withheld with its sentence or component. It is never guessed.

- **Correct:** it is current and it is the right item. It is not a stale authored default, a placeholder or an error message.
- **Intended:** the site's own page shows it to an ordinary first-time visitor once its scripts run. That visitor has the request's parameters or the page's defaults, with no login, no personalization and no A/B variant. It is never Harper's own reading of what the page should say.

Where the site's own script would show a wrong value, Harper shows the value only while it equals the right reading, and withholds it otherwise.

How the engine holds to it:

- **No data renders the withheld form.** A slot with no usable data (source off, value missing, too old) renders its binder's withheld form: the authored copy without values. `renderPage` passes `undefined` data to `Binder.render` for this.
- **Placeholders are caught.** A rendered slot that still carries text written only for missing data gets the withheld form instead. `hasPlaceholder` checks for it, with the app's own `placeholders` added.
- **Embedded data is the app's to check.** The built-in checks read only text a reader sees, never the contents of `<script>` or `<style>` (`hasPlaceholder`): JSON-LD and the like have their own grammar, and only the app knows what a filled block looks like. Its `isUnfilled` hook checks each rendered slot. A hook that throws counts as unfilled, so a broken check withholds rather than serves (`renderPage`).
- **A withheld form with a placeholder renders nothing.** A withheld form that still has one renders as an empty string.
- **Wrong site values are reported.** A value the site would show wrongly is withheld by the binder and reported through `Binder.divergence`: logged once per page version, counted as `donut-site-divergence`.
- **Never-shown blocks are removed.** Readers that apply no CSS (the default output's readers) would read them, so blocks no visitor sees with the page as loaded are removed (`StripOptions.neverShown`): hidden keyword lists, error and service-down messages.
- **Revealed content stays.** Authored content a visitor reveals with a click (tabs, dialogs) is intended and stays.

## Request path

```
client → edge (chooses what to route) → Harper <path>/<page path> → on a miss: edge → origin
```

- **The edge contract is checked before any fetch** (`resolveRequest`), in this order:
  1. A request carrying Harper's identity header has already passed through Harper; it gets 508, which stops loops.
  2. The edge token is compared in constant time; without a match the answer is 403.
  3. Only `GET` and `HEAD` are served.
  4. The forwarded host must be on `originHosts`.
- **The origin URL is built by concatenating strings, and its host is then checked.** `new URL(path, base)` would let a path like `//evil.example` change the host (`resolveRequest`).
- **The cache key is the origin URL alone,** with query parameters dropped except `queryAllowlist`. That holds while the origin returns the same HTML whatever the device, state or tracking parameters; a site where it doesn't is not a fit until the difference is modelled.
- **Request parameters never touch the stored page.** They only choose slot keys and what `render` sees (`RequestParams`).
- **The client's headers are never forwarded to the origin.** No table read takes the client's request, so a client's `Cache-Control: no-cache` never forces an origin fetch (`ShellStore`).
- **Traffic is never throttled.** Every request is answered from the stored page and values. Only misses, due refreshes and per-request sources reach the origin, and simultaneous per-request fetches for the same keys share one call (`fetchShared`).

## Origin access

- **Harper's identity header goes only to listed https hosts.** Pages are fetched only from `https` URLs on `originHosts` (`originUrlOf`). Sources fetch only `https` URLs on `originHosts` or `sourceHosts`, through the clients the plugin hands them (`sourceHttp`).
- **Secrets come only from the environment** (`resolveSettings`). A secret in `config.yaml` is refused, and one that isn't a valid header value fails at startup rather than in a request.
- **One fetch fits inside Harper's 10-second fill lock** (`requestOrigin`). Network errors, timeouts and 502/503/504 are retried while a 9-second budget lasts, so a second reader never starts a parallel fill. Only a 200's body is read, up to 16 MiB. Redirects are passed through, not followed, so a page is never stored under the wrong URL.
- **A fetch a request waits on gets one attempt, within `origin.liveTimeoutMs`.** Refreshes get the full timeout and retries (`sourceHttp`).

## Stored pages

- **Some answers are stored; the rest pass through** (`loadPageShell`).
  - Pages (200), permanent redirects (301, 308) and pages the origin says are gone (404, 410) are stored.
  - A gone page replaces the stored copy. Otherwise the old copy would go on being served while every request retried the origin.
  - A 200 that the app's `isNotFound` recognizes is stored as a 404.
  - Other answers pass through with `noCacheStore`, so a transient failure is never cached.
- **A stored page records the code that split it into slots** (`templateBuildId`, `PageShell.builtWith`). The hash covers:
  - the plugin's template and strip code;
  - the app's `templateCode` files and values;
  - the stripping config.

  A page built by other code is rebuilt on its next request (`handleRequest`). It is checked with a cached-only read first, because a normal read of an expired copy would also start a background refetch.
- **Binders read the page before stripping** (`buildTemplate`), because they need `data-*` attributes.
- **A claim inside another claimed element is dropped,** because the outer slot replaces the whole element.
- **A slot replaces a whole element,** because scripts change attributes as well as text.
- **A purge invalidates in its own transaction, then refetches** (`harperStore.refreshPage`). Inside a request's transaction, an invalidation staged before the refetch makes Harper discard the refetched record (Harper 5.4.3).

## Who the page is for

- **The default output is for readers that run no scripts and apply no CSS** (`resolveStripOptions`). For them, scripts, stylesheets, resource hints, `data-*` and `on*` attributes, browser-only meta tags, decorative SVGs and comments are not content, and whitespace runs are noise. Every removal can be turned off (`StripOptions`). With all of them off, the stored page keeps the origin's markup except the slots. That is the shape for readers who run the page's scripts, for whom binders decide what a slot renders.
- **Who a request is from feeds metrics and one response header, nothing else** (`classifyClient`). It is never part of the cache key and never changes what a page shows, so a misclassified client gets the same page as any other.
- **Classification cannot fail a request.** A classifier that throws, or returns a label that isn't short printable text, leaves the default classification in place. Labels become analytics dimensions and a header value, hence the limit.
- **Every metric dimension has a fixed set of values** (`ShellRuntime.pageLabel`, `metricLabel`). Each distinct combination becomes its own analytics series, so pages are counted by an app-chosen label (default: the page group), clients by their classified name and device, and origin answers by status, never by whatever path was requested or the raw user agent. Page labels may be up to 256 characters (`PAGE_LABEL_LENGTH`), so an app can label pages by path from a fixed list; client labels stay at 64. The plugin's own dimensions are bounded by construction; for labels an app supplies (`metricPage`, a classifier's name and device), `metricLabel` enforces only the shape and the app owns the bound.
- **Metrics never fail a request** (`ShellRuntime` constructor, `pageLabel`). A label hook that throws or returns unusable text counts as `other`, and a recorder that throws is logged at trace and ignored.

## Responses

- **By default, no ETag, Last-Modified or Age, and conditional requests get the full page** (`buildPageResponse`).
  - A validator is one more way a crawler could keep an old copy on Harper's word.
  - Last-Modified would be the fetch time, not the time the content changed. It is never sent.
  - Age would make any cache between Harper and the client count the response as already old. It is never sent.

  `x-harper-page-age` carries the age for debugging, and `donut-conditional-request` counts how often clients send validators.
- **With `validators: true`, the ETag is the content version** (`etagOf`). It is weak, because the br, gzip and identity bodies of one version differ in bytes. A 304 is safe because the content version changes whenever the page or any value in it does.
- **Compressed bodies are kept per content version** (`CompressedBodyCache`). Harper does not compress `server.http` responses, so the plugin compresses its own, br then gzip.
- **The content version identifies one body** (`contentVersion`). It covers:
  - the page's URL and fetch time;
  - every value's version;
  - every withheld value;
  - the version of every parameter a slot reads.

  So a cached entry can never serve bytes for a different body.
- **`render` sees only the parameters its slot declared in `reads`** (`renderPage`). A binder therefore cannot depend on a parameter the content version doesn't carry.
- **An output's content version covers everything it read** (`trackedContext`): its name, the request's URL, and every value, page, parameter and client field read through its context, sorted so read order doesn't matter. Its context is all an output may read, or a cached body could be served for other inputs.
- **Outputs keep the request contract** (`handleOutput` calls `resolveRequest`), so an output exposes nothing a page request couldn't.
- **No mount sits under another** (`resolveOutputs`). Harper hands a request to the first handler whose path prefix matches, so an output under the page path, or under another output, would never be reached reliably.

## Freshness

The rule: never serve data **known** to be out of date, bound data that only **might** be, and fetch from the origin only as often as the publisher's schedule requires.

- **Known changes are refreshed when they happen.**
  - A source with a daily `refreshAt` is refetched at that time by a job on each node's first worker, without waiting for a request (`refreshDueDailySnapshots`).
  - A row is also due when it was fetched before the policy's latest daily time, so moving `refreshAt` takes effect at the new time.
  - Attempts on a key are spaced `sources.retrySeconds` apart, so an outage isn't hammered.
  - `sources.backgroundRefresh: false` makes the job skip every run (`startDailyRefresh`), so nothing reaches the origin without a request. A daily time then takes effect on the first request after it, and a moved `refreshAt` only once each row expires at the old time.
  - `POST /admin/purge` refreshes a page or a source from outside.
- **Page groups refresh on their own schedule** (`pageExpiry`, `refreshDueDailyPages`). A group's daily time refetches its stored pages in place, `pages.refreshConcurrency` at a time, so a large group doesn't reach the origin at once and every page keeps being served until its refetch replaces it. An origin's `max-age` is used only within the group's bounds and never past its daily time, because origins often set it for browsers rather than for how often the page changes.
- **Purging many pages leaves each to its next request** (`purge`). A group, a prefix or everything is invalidated, not refetched, so a purge never sends the origin a burst. One URL is refetched at once.
- **Possible changes are bounded by cadence.**
  - Pages are refetched every `pages.refreshSeconds`.
  - Interval sources are refetched `ttlSeconds` after each fetch.
  - The stored copy is served while it refreshes, so no request waits on the origin (`pageServesStale`, `snapshotServesStale`).
- **Late publishers are retried.** The publisher's update can land after its stated time. Data unchanged at its daily time, or failing the source's `isCurrent`, is checked again every `retrySeconds` for at most `retryWindowSeconds` (`expiryOf`). The data in hand is still served meanwhile, because it is what the site shows.
- **Stale data has a limit.** A failed refresh serves the last good row until `staleSeconds` past its due refresh. After that the values are withheld and the page lists the source in `x-harper-withheld`. Staleness is judged when the read returns, not when the request started (`resolvePageData`).
- **Bad answers are not stored.** An empty or malformed answer is left out by the source, so the last good data stands in (`SourceDefinition.fetch`).
- **Pushed values are judged like fetched ones.** A pushed value is good until its `validUntil`, else for `ttlSeconds` after it was observed, and is withheld `staleSeconds` after that (`sourceAccess`, `resolveSource`). A pushed source must have `ttlSeconds`, or a value pushed without `validUntil` would be good for no time (`checkBasePolicies`).
- **An older observation never replaces a newer one** (`push`), so a feed that retries or reorders can't roll a value back. The check and the write are not one cluster-wide transaction: the rule holds on the node that takes the push, and replication keeps the later write.
- **A push is checked whole before anything is stored** (`push`), so a malformed batch never leaves some keys updated and others not.
- **Unchanged rows are not replicated.** Harper replicates a refreshed cache row only when it is newer, so an unchanged snapshot keeps its `lastModified` (`loadSnapshot`).
- **Harper's built-in scheduler isn't used.** It runs a job once per cluster, but a refreshed cache row is replicated only when it changed, so every node must refresh its own copy. Its heartbeat would also write a replicated row every minute (`startDailyRefresh`).
- **Policies change at runtime.** A `SourcePolicy` row overrides `mode`, `ttlSeconds`, `refreshAt`, `retryUnchanged` or `staleSeconds` without a restart (`applyOverride`).
  - A malformed field is ignored with a warning.
  - An override that would leave the source unable to run is ignored whole: scheduled with neither `ttlSeconds` nor `refreshAt` (it would refetch on every request), pushed without `ttlSeconds`, or a fetching mode for a source without `fetch` (`policyProblem`). The same defaults refuse to start (`checkBasePolicies`).

## Startup

- **A broken definition fails at load.** The app definition and settings are checked when the plugin loads (`resolveSettings`, `resolveApp`, `checkBasePolicies`). The component then fails on that worker instead of serving requests with a definition that would fail per request.
- **The plugin and the app share one module scope.** The plugin imports `appModule` from the application's directory, and the admin resources and `shellState` read the worker's runtime through a module both share (`activeRuntime`). That holds because Harper loads a plugin listed by an application in that application's scope.
- **The plugin must be inside the application.** With `applications.allowedDirectory: app`, a plugin linked from outside the application cannot load the app's module. Install it as a copy: a git or tarball install is one.
- **The package ships JavaScript** (`dist/`, built by `prepare`). Node strips no types under `node_modules`, so a TypeScript-only package would load in Harper's VM loader but not in an application's plain-Node tests.
- **The build id hashes the code that actually runs** (`templateBuildId`): the built `template.js` and `strip.js` once installed, the `.ts` sources in development. A new build of that code therefore rebuilds stored pages, as a source change does.
