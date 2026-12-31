# AppLovin MAX Proxy

Metica SmartFloor needs to read MAX revenue reports for selected apps and, where the partner agrees, to read and update the bid floors of those apps' ad units. This proxy lets a partner provide that access while keeping the AppLovin Report Key and Management Key on their own server.

You run the service and give Metica an independent proxy key. Each key grants access to specific **platform/package-name pairs**. You can change or revoke that access without rotating your AppLovin key. Metica calls the native MAX revenue report path with your base URL.

It serves `GET /maxReport` and, for keys that are explicitly configured for them, `GET /max/userAdRevenueReport` and the four Ad Unit Management routes (list ad units, read one, read its experiment, update it). Reports use the AppLovin **Report Key**. The ad unit routes use the **Management Key** and are available only if you supply it; without it the proxy stays reporting-only and refuses any key that is granted an ad unit route.

The implementation uses Node.js 22 or newer, with no external dependencies, database or UI.

## API contract

| Method | Native path | Purpose |
| --- | --- | --- |
| GET | `/maxReport` | Revenue, eCPM, impressions and fill rate for the key's apps |
| GET | `/max/userAdRevenueReport` | Per-user, or with a separate grant per-impression, ad revenue for one configured app per request (requires a scoped key grant; see User-level report) |
| GET | `/mediation/v1/ad_units` | List the ad units of the key's apps (see Ad unit management) |
| GET | `/mediation/v1/ad_unit/{id}` | Read one ad unit of the key's apps |
| POST | `/mediation/v1/ad_unit/{id}` | Update one ad unit of the key's apps, e.g. its bid floors. The only write route |
| GET | `/mediation/v1/ad_unit_experiment/{id}` | Read the experiment configuration of one ad unit of the key's apps |

Report requests go to `https://r.applovin.com/maxReport`, authenticated with your **Report Key** in `api_key`. Any other method or path returns `403` for a valid key and is never forwarded.

Every `/maxReport` request must include `package_name` and `platform` in `columns`, so each returned row can be checked against the key's app pairs. Requests without both columns return `400`. Aggregates without these two columns are not available through the proxy.

For `/maxReport`, supported query parameters are the documented report parameters: `columns`, `start`, `end`, `format`, `limit`, `offset`, `not_zero`, `filter_<column>` and `sort_<column>`, plus `having`. Each parameter is given once, as a plain `name=value` pair with a lowercase name and a URL-encoded value. Values with a fixed format are checked: dates as `YYYY-MM-DD`, `format` as `json` or `csv`, `limit`/`offset` as integers, `not_zero` as `0` or `1`, and `sort_<column>` as `ASC` or `DESC`. Other parameters, repeated parameters and malformed queries return `400`. The proxy builds the AppLovin request from the checked values, in the order given. AppLovin still validates its own reporting windows and column combinations.

Native statuses, fields and response envelopes are retained. Rows outside scope are removed from JSON `results` and CSV bodies; an existing JSON `count` is updated to the remaining row count. Kept rows retain their original bytes, numeric precision and field names. If no rows are removed, the response body is byte-identical to the upstream body. CSV headings and content type are preserved. A successful response whose rows cannot all be attributed to an app is refused with `502`.

## User-level report

`GET /max/userAdRevenueReport` is part of every deployment; there is no separate switch or environment variable. Each key still needs its own permission: a key can call it only if its `endpoints` include `GET /max/userAdRevenueReport` and it has a `user_level_report` section. Existing keys are not changed, so a key with only `GET /maxReport` gets `403` for this route, without a call to AppLovin.

To give an existing key access, add the grant and the section to its entry, then reload the configuration (see Revocation, quotas and errors). This synthetic example keeps the revenue report and adds the user-level report for one of the key's apps:

```json
{
  "replace-with-a-random-proxy-key": {
    "apps": [
      { "platform": "android", "package_name": "com.example.game" },
      { "platform": "android", "package_name": "com.example.othergame" }
    ],
    "endpoints": ["GET /maxReport", "GET /max/userAdRevenueReport"],
    "user_level_report": {
      "app": { "platform": "android", "package_name": "com.example.game" },
      "ad_unit_ids": ["0123456789abcdef"],
      "columns": ["Ad Unit ID", "Impressions", "Revenue"]
    },
    "rate_limits": {
      "reporting": { "requests": 600, "window_seconds": 3600 }
    },
    "revoked": false
  }
}
```

### One key for several apps and both platforms

One proxy key can cover every app you choose in the AppLovin account, on both platforms: list each platform/package-name pair in `apps`. For the user-level report, write `user_level_report` as a list with one section per app and platform:

```json
{
  "replace-with-a-random-proxy-key": {
    "apps": [
      { "platform": "android", "package_name": "com.example.game" },
      { "platform": "ios", "package_name": "com.example.game" }
    ],
    "endpoints": ["GET /maxReport", "GET /max/userAdRevenueReport"],
    "user_level_report": [
      {
        "app": { "platform": "android", "package_name": "com.example.game" },
        "ad_unit_ids": ["0123456789abcdef"],
        "columns": ["Ad Unit ID", "Impressions", "Revenue"]
      },
      {
        "app": { "platform": "ios", "package_name": "com.example.game" },
        "ad_unit_ids": ["fedcba9876543210"],
        "columns": ["Ad Unit ID", "Impressions", "Revenue"]
      }
    ]
  }
}
```

Each request returns one app. Request the apps one after another: only one user-level export runs at a time, and a parallel request gets `429` (see below). With more than one section, the caller must send both `platform` and `application` (the package name); a request without them returns `400`, and an app without a section `403`. Sections are independent: each has its own ad unit IDs, columns and optional `impression_columns`. An app may appear only once, and an ad unit ID under only one app. Apps in `apps` without a section keep their other grants but have no user-level access.

The list needs proxy 3.2.0 or later; older versions reject it at startup and at reload. The single-section form keeps working unchanged. Before you add a second app to an existing key, make sure its callers already send `platform` and `application`.

A shared key also shares its quota, expiry and revocation across all its apps. Raise `rate_limits` if needed, and use separate keys for apps whose access must end independently. There is no wildcard: a new app gets no access until you list it.

### A key for the user-level report alone

A separate key can also be limited to the user-level report alone:

```json
{
  "replace-with-a-random-proxy-key": {
    "apps": [{ "platform": "android", "package_name": "com.example.game" }],
    "endpoints": ["GET /max/userAdRevenueReport"],
    "user_level_report": {
      "app": { "platform": "android", "package_name": "com.example.game" },
      "ad_unit_ids": ["0123456789abcdef"],
      "columns": ["Ad Unit ID", "Impressions", "Revenue"]
    }
  }
}
```

Replace the key, package names and ad unit IDs with your own. The grant and the section must be added together; either one alone is rejected at startup and at reload. To end a key's user-level access, remove both from its entry and reload; for a key that has only the user-level grant, revoke or delete the key instead, because an empty `endpoints` list is rejected.

- `app` must be one of the key's own app pairs. A section gives access to this app only.
- `ad_unit_ids` lists the approved MAX ad unit IDs of that app (letters and digits, compared exactly). A report that contains any other ad unit is refused as a whole, so add a new ad unit here, and reload the configuration, before it serves traffic.
- `columns` lists the CSV columns the consumer may receive, from `Ad Unit ID`, `Placement`, `Waterfall`, `IDFA`, `IDFV`, `User Id`, `Impressions` and `Revenue`. It must include `Ad Unit ID`. The device and user identifiers `IDFA`, `IDFV` and `User Id` are returned only if you list them; list them only after the app owner has explicitly approved sharing them with this consumer. `Waterfall` needs proxy 3.1.1 or later: deploy that version before adding it to any key, because older versions reject the configuration at startup and at reload.
- `impression_columns` (optional) allows impression-level reports for this key and app; see below. Without it, `aggregated=false` returns `403`.

The caller sends `date` (`YYYY-MM-DD`). `aggregated`, `platform` and `application` may be sent, but only as `aggregated=true` or `aggregated=false` and a configured platform and package name, spelled as in the configuration; `platform` and `application` are required when the key covers several user-level apps. Other values return `400` or `403`, and other parameters return `400`. Without `aggregated`, or with `aggregated=true`, the proxy requests `https://r.applovin.com/max/userAdRevenueReport` for the selected app with `aggregated=true` (one row per user and ad unit) and your Report Key. AppLovin's reporting window (currently 45 days) and data availability (8 hours after the UTC day ends) apply.

AppLovin answers with a signed download link. The proxy does not return it. It downloads the file itself, only over HTTPS from AppLovin's export bucket (`storage.googleapis.com/applovin-externalreports/`, or the older `applovin-externalreports.s3.amazonaws.com`), without following redirects, within the same `UPSTREAM_TIMEOUT_MS` deadline. The JSON answer is limited to 64 KiB and the downloaded (decompressed) file to `MAX_USER_LEVEL_BYTES`; a larger file returns `502`. The file must be valid UTF-8 CSV with the seven aggregated columns above and, optionally, `Waterfall` (or the impression columns below for `aggregated=false`). AppLovin's current files include `Waterfall`; older files do not. If a key lists `Waterfall` and AppLovin sends a file without it, the request returns `502`. Rows are split by waterfall and the proxy does not merge them, so the same user and ad unit can appear on more than one row when an app runs several waterfalls; sum them, or list `Waterfall` to tell them apart. Every row must name one of the approved ad units and have a numeric revenue, and an aggregated row an integer impression count. If any check fails, the whole request returns `502` and no rows are returned. Otherwise the response is `200` with `Content-Type: text/csv; charset=utf-8`, containing only the configured columns in the configured order.

This differs from AppLovin's native endpoint: callers receive the checked CSV directly, not JSON with `ad_revenue_report_url`. A consumer that expects the native JSON link must be changed. AppLovin error statuses (for example `400` or `429`) are kept, without the proxy-error marker, together with `Retry-After`; the native error body is replaced by a fixed JSON message. Each request uses the key's reporting quota.

### Impression-level rows (`aggregated=false`)

A key gets one row per impression only if that app's `user_level_report` section also lists `impression_columns`, the impression-level columns the consumer may receive. This is a separate permission for the same key, app and approved ad units; keys without it keep the aggregated report only. Add it to the section and reload the configuration:

```json
"user_level_report": {
  "app": { "platform": "android", "package_name": "com.example.game" },
  "ad_unit_ids": ["0123456789abcdef"],
  "columns": ["Ad Unit ID", "Impressions", "Revenue"],
  "impression_columns": ["Date", "Ad Unit ID", "Ad Format", "Country", "Revenue"]
}
```

`impression_columns` must include `Ad Unit ID` and may list `Date`, `Ad Unit ID`, `Ad Unit Name`, `Waterfall`, `Ad Format`, `Placement`, `Country`, `Device Type`, `IDFA`, `IDFV`, `User ID`, `Revenue`, `Ad Placement`, `Network` and `Custom Data`. As for aggregated reports, the identifiers `IDFA`, `IDFV` and `User ID` are returned only if listed and only after explicit approval; treat `Custom Data`, which the app's integration fills in, the same way.

A request with `aggregated=false` asks AppLovin for the same app and date with `aggregated=false`, through the same link, host, deadline, size and one-export-at-a-time rules. The file must have the 13 columns of AppLovin's documented impression-level example (`Date` to `Ad Placement` above) and may also have `Network` and `Custom Data`, which AppLovin's field table lists but its example does not show. Header names are compared without case and surrounding spaces (the documented example writes ` Ad Placement` and `User ID`). Any other or missing column, a listed column that the file does not contain, a row for another ad unit, a non-numeric revenue or a `Date` not of the form `2026-12-01 15:53:07.39` refuses the whole request with `502`.

Output for the consumer (for example a DataPipe loader): `200`, `Content-Type: text/csv; charset=utf-8`, a header row with the configured `impression_columns` in the configured order and spelling, then one row per impression with the values as AppLovin wrote them (`Date` as given, whose timezone AppLovin does not state; `Revenue` in USD; `Ad Format` such as `BANNER`, `INTER` or `REWARD`). Rows are not re-sorted or summed. Fields that contain a comma, quote or line break are quoted. A file with no impressions returns the header row only.

Impression-level files are much larger than aggregated ones, one row per impression instead of per user. Raise `MAX_USER_LEVEL_BYTES` and the container memory accordingly (see below), or a large day returns `502`.

Only one user-level export runs at a time in each proxy process, across all keys. While one is running, another valid user-level request returns `429` with `X-Proxy-Error: 1` and `Retry-After: 30`, without contacting AppLovin and without using quota; retry after that delay. Invalid requests are still answered with `400`/`403` first. `/maxReport` requests are not affected. The slot is freed when the export has finished and its response has been sent, has failed, or the client has disconnected.

An export holds the whole file in memory while it is checked. Plan for up to about ten times `MAX_USER_LEVEL_BYTES` of memory for it (an estimate), in addition to what concurrent `/maxReport` requests use. The 32 MiB default suits small apps; one row is written per user and ad unit, so raise the limit, together with the container's memory, for apps with many daily users.

## Ad unit management

The four `/mediation/v1/` routes forward to AppLovin's Ad Unit Management API at `https://o.applovin.com`, with your **Management Key** in the `Api-Key` header. They are served only if `APPLOVIN_MANAGEMENT_KEY` is set, and only to keys whose `endpoints` list the route. Each route is a separate grant, so a key can be given reads only, or reads plus updates:

```json
{
  "replace-with-a-random-proxy-key": {
    "label": "metica-smartfloor",
    "apps": [{ "platform": "android", "package_name": "com.example.game" }],
    "endpoints": [
      "GET /maxReport",
      "GET /mediation/v1/ad_units",
      "GET /mediation/v1/ad_unit/{id}",
      "POST /mediation/v1/ad_unit/{id}",
      "GET /mediation/v1/ad_unit_experiment/{id}"
    ],
    "rate_limits": {
      "reporting": { "requests": 600, "window_seconds": 3600 },
      "mediation": { "requests": 1000, "window_seconds": 3600 }
    }
  }
}
```

`{id}` is written literally in the grant and stands for any ad unit ID (8 to 64 letters and digits). Other mediation paths and methods, including ones AppLovin offers, return `403` without contacting AppLovin. `label` (optional, up to 64 letters, digits, spaces, dots, dashes or underscores) names the key in the audit log.

**What the grants allow.** The Management Key can change every ad unit in your AppLovin account. The proxy limits a key to the ad units of its own apps, but within those, `POST /mediation/v1/ad_unit/{id}` is not limited to bid floors: the caller can change anything AppLovin's update accepts, such as the name, `disabled`, network ad unit IDs, frequency capping and segments. The proxy does not restrict which fields an update may change, because AppLovin requires the complete configuration of each changed network and adds fields over time. Grant the POST route only to consumers you trust with the whole configuration of those ad units. AppLovin answers an update with the full ad unit, including `ad_network_settings` and `bid_floors`, and the proxy returns that answer, so a key with only the POST grant can also read the ad units it can update.

Scope works on the key's platform/package-name pairs, as for reports:

- `GET /mediation/v1/ad_units` returns AppLovin's JSON array without the ad units of other apps (or without `platform`/`package_name`). If nothing is removed, the body is unchanged. A response that is not a JSON array returns `502`.
- For the `{id}` routes, the proxy first reads the ad unit's summary from AppLovin (`GET /mediation/v1/ad_unit/{id}` without parameters) to find its app. An ad unit of another app returns `403` and the actual request is not sent. AppLovin's own answer to that lookup, for example `404` for an unknown ad unit, is returned as it is. Each `{id}` request therefore makes two AppLovin requests.
- `limit` and `offset` on `GET /mediation/v1/ad_units` return `400`. AppLovin documents no paging for this list, and filtering a page could return a short or empty page before the list ends, which would stop a client early.

Query parameters, such as `fields=ad_network_settings,bid_floors`, are forwarded exactly as sent, without `api_key`. Note that AppLovin returns only an ad unit's summary unless `fields` is given.

`POST /mediation/v1/ad_unit/{id}` forwards the request body byte for byte, with the caller's `Content-Type` (default `application/json`). Its contents are not checked against a schema, except for the fields that say which ad unit and app it is for:

- The body must be one JSON object; otherwise `400`.
- If it has a top-level `id`, `platform` or `package_name`, they must name the ad unit in the path and its app; otherwise `403`. Without them, the path decides.
- A top-level field given twice (also through an escape such as `\u0069d`), or one of these three spelled differently (`ID`, `Platform`, `package-name`, ...), returns `400`, because AppLovin could read it differently from the proxy.

The body must arrive within the update deadline (`UPSTREAM_UPDATE_TIMEOUT_MS`, default 60 seconds, which also covers the ownership lookup and AppLovin's answer); otherwise `408`. Bodies larger than `MAX_REQUEST_BYTES` return `413`; the proxy discards the rest of the body, up to `UPSTREAM_TIMEOUT_MS`, so the client receives the `413`.

**Retrying updates.** If the update was sent but AppLovin's answer did not arrive (timeout or network failure), the proxy returns `502` with a message that the update may have been applied. Read the ad unit back before retrying. There are no automatic retries.

**Audit log.** Each update request that passes the endpoint grant writes one JSON line to standard output, whether it succeeds or not:

```json
{"time":"2026-12-18T10:00:00.000Z","event":"ad_unit_update","key":"metica-smartfloor","ad_unit_id":"0123456789abcdef","app":"android/com.example.game","status":200,"upstream_status":200,"body_sha256":"…"}
```

`key` is the entry's `label`, or `key-` and the first 12 hex digits of the key's SHA-256 if there is none. `app` is the owning app from the lookup, `status` the status sent to the caller (`null` if the client disconnected first), `upstream_status` AppLovin's status for the update (`null` if it was not sent or not answered), and `body_sha256` the SHA-256 of the request body. The body itself, the proxy key and the AppLovin keys are never logged. Reads are not audited.

AppLovin's statuses, bodies, `Content-Type` and `Retry-After` are returned unchanged and without the proxy-error marker, so a `400`, `404` or `429` from AppLovin can be told apart from the proxy's own errors. Responses that would echo either AppLovin key return `502`.

Mediation requests count against the key's own `mediation` quota (default 1000 units per hour), separately from `reporting`. A list request costs one unit and an `{id}` request two, one for each AppLovin call, so the units match AppLovin's own count: its limit is 2,000 mediation requests per hour per account. If several consumers share the account, keep their combined `mediation` quotas at or below 2,000.

## Configure and run

Get the Report Key from your AppLovin account's Keys page and supply it through your deployment's secret environment. Set `APPLOVIN_MANAGEMENT_KEY` the same way only if keys need the ad unit routes; it can change your ad units, so leave it unset for a reporting-only deployment. If it is unset, a configuration that grants any `/mediation/` route is rejected at startup and at reload. Generate a separate random proxy key for each consumer, for example with `openssl rand -hex 32`. Never use a Metica SDK key, an app ID or any other value shipped inside a game as the proxy key.

```sh
cp access-keys.example.json access-keys.json
# Edit the private file: replace the example key and app pairs.
# Inject APPLOVIN_REPORT_KEY (and, for ad unit routes, APPLOVIN_MANAGEMENT_KEY) from your secret manager.
node server.js
```

No `npm install` is necessary. The private configuration looks like this:

```json
{
  "replace-with-a-random-proxy-key": {
    "apps": [
      { "platform": "android", "package_name": "com.example.game" },
      { "platform": "android", "package_name": "com.example.othergame" }
    ],
    "endpoints": ["GET /maxReport"],
    "rate_limits": {
      "reporting": { "requests": 600, "window_seconds": 3600 }
    },
    "revoked": false
  }
}
```

Platforms are `android`, `ios` or `fireos`. Package names are literal and case-sensitive. Android permission does not grant iOS permission for the same bundle/package name. `endpoints` may contain `GET /maxReport`, `GET /max/userAdRevenueReport` (only together with a `user_level_report` section, see User-level report) and the four ad unit grants (see Ad unit management); any other entry is rejected. `rate_limits` may set `reporting` and `mediation`. Proxy keys must be at least 32 characters, and unknown fields are rejected. An optional `label` names the key in the audit log. Optionally set `expires_at` to an ISO 8601 timestamp with a timezone.

| Environment variable | Purpose | Default |
| --- | --- | --- |
| `APPLOVIN_REPORT_KEY` | Real AppLovin Report Key | Required |
| `APPLOVIN_MANAGEMENT_KEY` | Real AppLovin Management Key, for the ad unit routes | Unset (ad unit routes off) |
| `ACCESS_KEYS_FILE` | Private access configuration | `./access-keys.json` |
| `BASE_PATH` | Constant mount prefix, e.g. `/max-proxy/v1`; no trailing slash | Empty |
| `HOST` | Listen address | `0.0.0.0` |
| `PORT` | Listen port | `3000` |
| `UPSTREAM_TIMEOUT_MS` | Total request deadline | `30000` |
| `UPSTREAM_UPDATE_TIMEOUT_MS` | Total deadline for an ad unit update, including its body | `60000` |
| `MAX_RESPONSE_BYTES` | Maximum decompressed upstream response for `/maxReport` | `134217728` (128 MiB) |
| `MAX_USER_LEVEL_BYTES` | Maximum decompressed user-level report file | `33554432` (32 MiB) |
| `MAX_REQUEST_BYTES` | Maximum ad unit update body | `1048576` (1 MiB) |

Version 3 was a breaking change from version 2: `store_id` is not accepted, and reports must list `package_name` and `platform` (below). Version 3.1 adds the ad unit routes as explicit per-route grants with ownership checks (see Ad unit management); existing version 3 configurations work unchanged. Version 3.2 lets one key cover several apps in the user-level report (see One key for several apps and both platforms); existing configurations and callers work unchanged.

Callers must change too. Every report request must list both `package_name` and `platform` in `columns`, even when the key covers a single app; a version 2 query such as `columns=day,package_name,impressions` now returns `400`. The parameter rules under API contract also apply. Before switching a consumer to this version, confirm the exact query it sends.

## Authentication and scope

Send the proxy key in the `Api-Key` header or the native `api_key` query parameter. If both are supplied, the header takes precedence. The caller's key is never forwarded; your Report Key or Management Key is added to the upstream request.

Supplied `filter_platform` and `filter_package_name` values must be within scope. Missing filters are injected with **all** applicable values, so an unfiltered portfolio request can return every authorized app. Every returned JSON or CSV row must carry `package_name` and `platform`, and only rows for the key's exact app pairs are returned.

AppLovin applies `limit` and `offset` before the proxy removes rows. If the selected platforms and packages include a combination the key does not allow (a key for Android app A and iOS app B also selects iOS A and Android B), a page can come back shorter than `limit`, or empty, while more rows remain. A short page is not proof that the report has ended. For a complete paginated export, request one exact app pair at a time with `filter_platform` and `filter_package_name`; no other combination is then selected.

## Calling the proxy

Set `BASE` to your deployment URL, including its prefix if any, and set `PROXY_KEY` securely. Use dates for which AppLovin has completed data.

```sh
# Native query authentication; no app filter required.
curl --get "$BASE/maxReport" \
  --data-urlencode "api_key=$PROXY_KEY" \
  --data-urlencode 'start=2026-12-01' \
  --data-urlencode 'end=2026-12-02' \
  --data-urlencode 'columns=day,package_name,platform,impressions,estimated_revenue' \
  --data-urlencode 'format=json'

# Header authentication returns the same scoped report. Use format=csv for CSV.
curl --get "$BASE/maxReport" -H "Api-Key: $PROXY_KEY" \
  --data-urlencode 'start=2026-12-01' \
  --data-urlencode 'end=2026-12-02' \
  --data-urlencode 'columns=day,package_name,platform,impressions,estimated_revenue' \
  --data-urlencode 'format=json'

curl "$BASE/_proxy/health"
```

The only operational route is unauthenticated `GET {base}/_proxy/health`, returning `200` and `{"status":"ok"}`. Other `/_proxy/` routes are reserved.

## Revocation, quotas and errors

Configuration is loaded at startup. After atomically replacing the private JSON file, send `SIGHUP` to the `node` process to reload it, or restart the service. An `npm start` wrapper exits on `SIGHUP` without forwarding it, so the previous configuration stays active. A valid reload takes effect for new requests immediately; requests already authorized may finish. Invalid replacements are rejected and the previous configuration remains active. Set `revoked: true`, remove a key, or give it an expiry to end access. Keep a revoked entry if you want the explicit “revoked” response instead of “unknown”.

Quotas are per consumer, with separate `reporting` and `mediation` counters. The example/default quotas are **local policy choices**, not a claim about AppLovin's reporting allowance. Local throttles include `Retry-After` and `X-RateLimit-Remaining`. Quota history survives configuration reloads.

Limiters are in memory. Run one instance per AppLovin account, or enforce shared quotas at your gateway before scaling horizontally. A process restart resets local counters; other tools using the same AppLovin Report Key also consume the upstream allowance.

Proxy-originated errors are JSON, with `X-Proxy-Error: 1`:

| Status | Meaning |
| --- | --- |
| `400` | Malformed or unsupported query, repeated parameter, missing `package_name`/`platform` columns, missing `platform`/`application` when the key covers several user-level apps, duplicate `Api-Key` header, `limit`/`offset` on the ad unit list, or an ad unit update that is not one JSON object or repeats or re-spells `id`/`platform`/`package_name` |
| `401` | Key missing, unknown, revoked or expired; the message distinguishes these |
| `403` | App pair, method or path outside scope, an ad unit of another app or an update body naming another ad unit or app, a user-level platform/application that does not match the configuration, or `aggregated=false` without `impression_columns` |
| `404` | Wrong base prefix or unknown reserved operational route |
| `408` | Ad unit update body not received within `UPSTREAM_UPDATE_TIMEOUT_MS` |
| `413` | Ad unit update body larger than `MAX_REQUEST_BYTES` |
| `429` | Local per-key quota exceeded, or another user-level export is running |
| `502` | Upstream unavailable/timed out, unreadable/unverifiable response, row or ad unit without app identity, user-level link or file that fails its checks, protected credential echo or response buffer limit exceeded |

For `/maxReport` and the ad unit routes, native AppLovin error statuses and bodies pass through unchanged, preserving the distinction between upstream `400`, `403` and `429`. They do not receive the proxy-error marker. Network failures use `502`, not `503`. There are no automatic retries.

Responses are buffered before scope and credential checks. A truncated response is never returned as a complete successful report. Client disconnections cancel upstream requests. Redirects are not followed; `Location`, `Set-Cookie` and upstream authentication headers are not exposed. Both AppLovin keys are checked against response bodies and forwarded header values. Responses use `Cache-Control: no-store`.

## Deploy

```sh
docker build -t applovin-max-proxy .
docker run --rm -p 127.0.0.1:3000:3000 \
  -e APPLOVIN_REPORT_KEY \
  -v "$PWD/access-keys.json:/app/access-keys.json:ro" \
  applovin-max-proxy
```

The container runs as the non-root `node` user. Ensure it can read the mounted configuration. The image contains only runtime source and package metadata; private configs and `.env` files are excluded.

Put the service behind HTTPS. Keep the Report Key and Management Key in your secret manager and the access file private. Disable query-string and credential-header logging at ingress: reporting clients may authenticate in the query. The application logs fixed startup/reload messages and one audit line per ad unit update (see Ad unit management), without URLs, request bodies, upstream errors or credentials. Choose response limits and request concurrency appropriate to the report sizes and available memory; use native pagination for large reports, one exact app pair per paginated export (see Authentication and scope).

## Verification and handover

```sh
npm test
```

The offline suite covers the allowed routes, user-level link and file checks, ad unit ownership checks, list filtering, byte-for-byte updates, both authentication methods, exact app-pair isolation, portfolio injection, query validation, native JSON/CSV filtering, rows without app identity, revocation, quotas, error distinction, credential echoes and actual HTTP transport failures. It makes no account changes or external API calls.

`test/integration.test.js` runs every endpoint end to end: it starts the real `server.js` process with a configuration file and points it at a local mock of AppLovin. The mock's responses are synthetic, so it cannot detect a change on AppLovin's side.

`npm run test:coverage` runs the same suite and fails if `server.js` and `lib/` fall below 100% line, 97% branch or 97% function coverage, so new code needs tests. Raise the branch and function thresholds in `package.json` when coverage improves; do not lower them to merge untested code. A new file is counted only once a test loads it. It uses Node's built-in coverage, with no dependencies. GitHub Actions (`.github/workflows/test.yml`) runs it on Node.js 22 and 24 for every push to `main` and every pull request to `main`.

To run the opt-in live read checks, inject the Report Key securely (leave `APPLOVIN_MANAGEMENT_KEY` unset) and choose two packages with data under that account on the same platform:

```sh
TEST_PACKAGE_NAME=com.example.game \
TEST_DENIED_PACKAGE_NAME=com.example.othergame \
TEST_PLATFORM=android \
TEST_DATE=2026-12-09 \
npm run test:live
```

`TEST_DATE` defaults to yesterday UTC; choose a completed day if needed. The script starts a temporary proxy with a private temporary configuration, compares JSON/CSV reports with direct AppLovin responses, and checks both auth methods, multi-app reporting and denials. It logs check results only and cleans up the process and temporary file. Reports can change between reads, so investigate any live parity failure before treating it as a proxy defect.

Give Metica your base URL, the independently generated proxy key through a secure channel, the exact app pairs in scope and your per-key quota. Confirm the two auth methods return identical results, portfolio queries include all scoped apps, out-of-scope requests are denied, invalid keys return `401`, no account credential is exposed, and health returns `200`. If you granted ad unit routes, also confirm that `GET /mediation/v1/ad_units` lists only the in-scope apps' ad units and that an ad unit of another app returns `403`.

AppLovin reference: [Revenue Reporting API](https://support.applovin.com/en/max/reporting-apis/revenue-reporting-api).

## License

MIT. This is an independent project, not an official AppLovin product.
