import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { AD_UNIT_REQUEST_UNITS, ProxyError, mediationQuery, mediationRoute, pair, parseTarget, quotaLimiter, reportingQuery,
  userLevelQuery, validateAccessKeys } from './lib/policy.js';
import { adUnitOwner, adUnitPage, filterAdUnits, verifyAdUnitUpdate, filterResponse, leaksCredential, userLevelCsv,
  userLevelLink } from './lib/response.js';
export { validateAccessKeys } from './lib/policy.js';

// Reporting operations: GET of the MAX revenue report and of the user-level ad revenue report.
const UPSTREAM_REPORT = 'https://r.applovin.com/maxReport';
const UPSTREAM_USER_LEVEL = 'https://r.applovin.com/max/userAdRevenueReport';
// Ad Unit Management API, authenticated with the Management Key in the Api-Key header.
const UPSTREAM_MEDIATION = 'https://o.applovin.com';
// AppLovin warns that the unpaged ad unit list may time out or fail for large accounts.
const AD_UNIT_PAGE_SIZE = 100;
// The user-level response from r.applovin.com is a small JSON object holding the download link.
const USER_LEVEL_LINK_BYTES = 64 * 1024;
const USER_LEVEL_RETRY_SECONDS = '30';

// User-level exports buffer and check a whole file, so only one runs at a time in this
// process. The slot is freed only after the handler has finished with its buffers and
// the response is closed (sent, failed or abandoned by the client).
let userLevelExportRunning = false;

function takeUserLevelSlot(res) {
  userLevelExportRunning = true;
  let holds = 2;
  const release = () => {
    holds -= 1;
    if (holds === 0) {
      userLevelExportRunning = false;
    }
  };
  if (res.closed) {
    release();
  } else {
    res.once('close', release);
  }
  return release;
}

export function createProxy({ accessKeys, reportKey, managementKey, basePath = '', timeoutMs = 30_000, updateTimeoutMs = 60_000,
  maxResponseBytes = 128 * 1024 * 1024, maxUserLevelBytes = 32 * 1024 * 1024, maxRequestBytes = 1024 * 1024,
  fetchImpl = fetch, now = Date.now, audit = line => console.log(line) }) {
  const unpadded = value => typeof value === 'string' && value.trim() && value === value.trim();
  if (!unpadded(reportKey)) {
    throw new Error('The AppLovin Report Key must be nonempty and unpadded');
  }
  // The Management Key is optional. Without it, no key may be granted a mediation route.
  if (managementKey !== undefined && !unpadded(managementKey)) {
    throw new Error('The AppLovin Management Key must be nonempty and unpadded');
  }
  const secrets = managementKey === undefined ? [reportKey] : [reportKey, managementKey];
  const checkPermissions = config => {
    const checked = validateAccessKeys(config);
    if ([...checked.keys()].some(key => secrets.includes(key))) throw new Error('Proxy keys must be independent');
    if (managementKey === undefined && [...checked.values()].some(permission => permission.mediation)) {
      throw new Error('Mediation endpoints need the AppLovin Management Key');
    }
    return checked;
  };
  let permissions = checkPermissions(accessKeys);
  if (basePath && (!/^\/[A-Za-z0-9_/-]+$/.test(basePath) || basePath.endsWith('/') || basePath.includes('//'))) throw new Error('Invalid BASE_PATH');
  for (const value of [timeoutMs, updateTimeoutMs, maxResponseBytes, maxUserLevelBytes, maxRequestBytes]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid resource limit');
  }
  const consume = quotaLimiter(now);

  // Reads the request body within the request deadline and size limit. A body that is
  // too large or too slow is not buffered further.
  function readRequest(req, signal) {
    return new Promise((resolve, reject) => {
      if (Number(req.headers['content-length']) > maxRequestBytes) {
        return reject(new ProxyError(413, 'Request body exceeds configured limit'));
      }
      const chunks = [];
      let length = 0;
      const cleanup = () => {
        req.off('data', onData); req.off('end', onEnd); req.off('error', onError);
        signal.removeEventListener('abort', onAbort);
      };
      const fail = error => { cleanup(); chunks.length = 0; reject(error); };
      const onData = chunk => {
        length += chunk.length;
        if (length > maxRequestBytes) return fail(new ProxyError(413, 'Request body exceeds configured limit'));
        chunks.push(chunk);
      };
      const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks)); };
      const onError = () => fail(new ProxyError(400, 'Request body could not be read'));
      const onAbort = () => fail(new ProxyError(408, 'Request body not received before the deadline'));
      if (signal.aborted) return onAbort();
      req.on('data', onData); req.on('end', onEnd); req.on('error', onError);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // Sends an upstream answer as-is: native status, body and content type, no proxy-error marker.
  function relay(res, response, body) {
    if (leaksCredential(body.toString('utf8'), secrets)) {
      throw new ProxyError(502, 'Upstream response contained a protected credential');
    }
    if (response.status < 200 || response.status >= 600 || (response.status >= 300 && response.status < 400)) {
      throw new ProxyError(502, 'Unexpected upstream status');
    }
    res.statusCode = response.status;
    for (const name of ['content-type', 'retry-after']) {
      const value = response.headers.get(name);
      if (value && !leaksCredential(value, secrets)) res.setHeader(name, value);
    }
    res.end(body);
  }

  function mediationFetch(path, search, controller, init = {}) {
    const url = new URL(path + search, UPSTREAM_MEDIATION);
    return fetchImpl(url, { method: 'GET', redirect: 'manual', signal: controller.signal, ...init,
      headers: { 'Api-Key': managementKey, ...init.headers } });
  }

  async function handleMediation(req, res, { route, permission, clientKey, rawPairs, controller, update }) {
    const search = mediationQuery(rawPairs);
    // The proxy pages the list itself: filtering removes other apps' units from a page,
    // so a client's page could come back short or empty before the list ends.
    if (route.list && rawPairs.some(([name]) => name === 'limit' || name === 'offset')) {
      throw new ProxyError(400, 'limit and offset are not supported on the ad unit list');
    }
    const body = req.method === 'POST' ? await readRequest(req, controller.signal) : undefined;
    if (update) update.bodySha256 = body && createHash('sha256').update(body).digest('hex');
    controller.signal.throwIfAborted();
    const scope = { pairs: permission.pairs };
    if (route.list) {
      const units = [];
      let buffered = 0;
      let onlyPage = null;
      for (;;) {
        // Each page is one AppLovin call and one quota unit. The caller gets nothing before the last page.
        res.setHeader('X-RateLimit-Remaining', consume(clientKey, permission.limits.mediation));
        const pageQuery = mediationQuery([...rawPairs, ['limit', String(AD_UNIT_PAGE_SIZE)], ['offset', String(units.length)]]);
        const response = await mediationFetch(route.upstreamPath, pageQuery, controller);
        const page = await readBody(response, controller, maxResponseBytes - buffered);
        if (!response.ok) return relay(res, response, page);
        buffered += page.length;
        const pageUnits = adUnitPage(page);
        if (pageUnits.length > AD_UNIT_PAGE_SIZE) throw new ProxyError(502, 'Upstream ad unit page exceeds the requested limit');
        // AppLovin's documented end of the list is an empty page, so a short page is not taken as the end.
        if (!pageUnits.length) {
          const kept = filterAdUnits(units, scope);
          return relay(res, response, onlyPage && kept.length === units.length ? onlyPage : Buffer.from(JSON.stringify(kept)));
        }
        onlyPage = units.length ? null : page;
        units.push(...pageUnits);
      }
    }
    res.setHeader('X-RateLimit-Remaining', consume(clientKey, permission.limits.mediation, AD_UNIT_REQUEST_UNITS));
    // Resolve the ad unit's owning app and check it before the request itself is sent.
    // AppLovin's own error for the lookup (e.g. 400 for an unknown unit) is relayed.
    const lookup = await mediationFetch(`/mediation/v1/ad_unit/${route.adUnitId}`, '', controller);
    const summary = await readBody(lookup, controller, maxResponseBytes);
    if (!lookup.ok) return relay(res, lookup, summary);
    const owner = adUnitOwner(summary);
    if (update) update.app = `${owner.platform}/${owner.package_name}`;
    if (!scope.pairs.has(pair(owner))) {
      throw new ProxyError(403, 'Ad unit outside key scope');
    }
    let init = {};
    if (req.method === 'POST') {
      verifyAdUnitUpdate(body, route.adUnitId, owner);
      init = { method: 'POST', body, headers: { 'Content-Type': req.headers['content-type'] || 'application/json' } };
      update.sent = true;
    }
    const response = await mediationFetch(route.upstreamPath, search, controller, init);
    if (update) update.upstreamStatus = response.status;
    return relay(res, response, await readBody(response, controller, maxResponseBytes));
  }

  async function readBody(response, controller, limit) {
    const chunks = [];
    let length = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > limit) {
          controller.abort();
          throw new ProxyError(502, 'Upstream response exceeds configured buffer limit');
        }
        chunks.push(Buffer.from(chunk));
      }
    }
    return Buffer.concat(chunks);
  }

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    let update = null;
    const disconnected = () => { if (!res.writableFinished) controller.abort(); };
    let releaseUserLevelSlot = null;
    res.on('close', disconnected);
    const sendError = error => {
      if (res.destroyed) return;
      if (error.status === 413 && !req.complete) {
        // Discard the rest of the body so the client can read the 413 instead of a
        // broken connection, but only until the request deadline.
        const stop = setTimeout(() => req.destroy(), timeoutMs);
        stop.unref();
        req.once('end', () => clearTimeout(stop));
        req.once('close', () => clearTimeout(stop));
        req.resume();
      } else if (!req.complete) {
        res.setHeader('Connection', 'close');
      }
      res.writeHead(error.status, { 'Content-Type': 'application/json', 'X-Proxy-Error': '1', ...error.headers });
      res.end(JSON.stringify({ error: error.message }));
    };
    try {
      const { path, query, rawPairs } = parseTarget(req.url, basePath);
      if (path === '/_proxy/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"status":"ok"}');
      }
      if (path === '/_proxy' || path.startsWith('/_proxy/')) throw new ProxyError(404, 'Not found');
      if (req.headersDistinct['api-key']?.length > 1) throw new ProxyError(400, 'Duplicate Api-Key header');
      const clientKey = req.headers['api-key'] ?? query.get('api_key');
      if (!clientKey) throw new ProxyError(401, 'Proxy key missing');
      const permission = permissions.get(clientKey);
      if (!permission) throw new ProxyError(401, 'Proxy key unknown');
      if (permission.revoked) throw new ProxyError(401, 'Proxy key revoked');
      if (permission.expiresAt <= now()) throw new ProxyError(401, 'Proxy key expired');
      if (path.startsWith('/mediation/')) {
        const route = mediationRoute(req.method, path);
        if (!route || !permission.endpoints.has(route.grant)) {
          throw new ProxyError(403, 'Endpoint outside key scope');
        }
        if (req.method === 'POST') {
          // Updates get their own deadline and one audit line each.
          clearTimeout(timer);
          timer = setTimeout(() => controller.abort(), updateTimeoutMs);
          timer.unref();
          update = { key: permission.label, adUnitId: route.adUnitId, app: null, sent: false, upstreamStatus: null, bodySha256: null };
        }
        return await handleMediation(req, res, { route, permission, clientKey, rawPairs, controller, update });
      }
      if (!permission.endpoints.has(`${req.method} ${path}`)) {
        throw new ProxyError(403, 'Endpoint outside key scope');
      }

      if (path === '/max/userAdRevenueReport') {
        const { search, impressions } = userLevelQuery(permission.userLevel, query);
        controller.signal.throwIfAborted();
        if (userLevelExportRunning) {
          throw new ProxyError(429, 'A user-level export is already running', { 'Retry-After': USER_LEVEL_RETRY_SECONDS });
        }
        res.setHeader('X-RateLimit-Remaining', consume(clientKey, permission.limits.reporting));
        releaseUserLevelSlot = takeUserLevelSlot(res);
        const url = new URL(UPSTREAM_USER_LEVEL);
        url.search = `${search}&api_key=${encodeURIComponent(reportKey)}`;
        const response = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: controller.signal });
        const body = await readBody(response, controller, USER_LEVEL_LINK_BYTES);
        // Native error statuses are kept without the proxy-error marker, as for /maxReport,
        // but the native body is replaced: only the status and Retry-After are passed on.
        if (response.status >= 400 && response.status < 600) {
          const retryAfter = response.headers.get('retry-after');
          if (retryAfter && !leaksCredential(retryAfter, secrets)) {
            res.setHeader('Retry-After', retryAfter);
          }
          res.writeHead(response.status, { 'Content-Type': 'application/json' });
          return res.end('{"error":"AppLovin user-level report request failed"}');
        }
        if (response.status !== 200) {
          throw new ProxyError(502, 'AppLovin user-level report request failed');
        }
        // The signed link is fetched here with the same deadline, no redirects and its own size limit.
        const link = userLevelLink(body);
        const download = await fetchImpl(link, { method: 'GET', redirect: 'manual', signal: controller.signal });
        const csv = await readBody(download, controller, maxUserLevelBytes);
        if (download.status !== 200) {
          throw new ProxyError(502, 'User-level report download failed');
        }
        const data = userLevelCsv(csv, permission.userLevel, impressions);
        if (leaksCredential(data.toString('utf8'), [...secrets, link])) {
          throw new ProxyError(502, 'Upstream response contained a protected credential');
        }
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8' });
        return res.end(data);
      }

      // The upstream query is rebuilt from validated values; no client text is forwarded as-is.
      const { search, scope } = reportingQuery(permission, query);
      controller.signal.throwIfAborted();
      res.setHeader('X-RateLimit-Remaining', consume(clientKey, permission.limits.reporting));
      const url = new URL(UPSTREAM_REPORT);
      url.search = `${search}&api_key=${encodeURIComponent(reportKey)}`;
      const response = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: controller.signal });
      let data = await readBody(response, controller, maxResponseBytes);
      if (leaksCredential(data.toString('utf8'), secrets)) throw new ProxyError(502, 'Upstream response contained a protected credential');
      // Nothing is sent before it has passed scope and credential checks.
      if (response.status >= 200 && response.status < 300) {
        data = filterResponse(data, response.headers.get('content-type') || '', scope);
      }
      // Preserve native error statuses/bodies (in particular 400 versus 429).
      // Never follow or expose redirects, cookies, account auth, or stale framing.
      res.statusCode = response.status;
      for (const name of ['content-type', 'retry-after', 'content-disposition']) {
        const value = response.headers.get(name);
        if (value && !leaksCredential(value, secrets)) res.setHeader(name, value);
      }
      res.end(data);
    } catch (error) {
      let failure = error instanceof ProxyError ? error
        : new ProxyError(502, controller.signal.aborted ? 'Upstream timeout or request cancelled' : 'Upstream unavailable');
      if (update?.sent) {
        // AppLovin may have applied an update whose answer is not passed on.
        failure = new ProxyError(failure.status, `${failure.message}; the update may have been applied, read the ad unit back before retrying`,
          failure.headers);
      }
      sendError(failure);
    } finally {
      clearTimeout(timer);
      res.off('close', disconnected);
      if (update) {
        audit(JSON.stringify({ time: new Date(now()).toISOString(), event: 'ad_unit_update', key: update.key,
          ad_unit_id: update.adUnitId, app: update.app, status: res.headersSent ? res.statusCode : null,
          upstream_status: update.upstreamStatus, body_sha256: update.bodySha256 }));
      }
      if (releaseUserLevelSlot) {
        releaseUserLevelSlot();
      }
    }
  });
  server.replaceAccessKeys = config => {
    permissions = checkPermissions(config);
    // Previously authorized requests already in flight may finish. New requests
    // immediately see the replacement; quota history survives a reload.
  };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const readConfig = () => JSON.parse(readFileSync(process.env.ACCESS_KEYS_FILE || './access-keys.json', 'utf8'));
    const server = createProxy({ accessKeys: readConfig(), reportKey: process.env.APPLOVIN_REPORT_KEY,
      managementKey: process.env.APPLOVIN_MANAGEMENT_KEY,
      basePath: process.env.BASE_PATH || '',
      timeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS || 30000),
      updateTimeoutMs: Number(process.env.UPSTREAM_UPDATE_TIMEOUT_MS || 60000),
      maxResponseBytes: Number(process.env.MAX_RESPONSE_BYTES || 128 * 1024 * 1024),
      maxUserLevelBytes: Number(process.env.MAX_USER_LEVEL_BYTES || 32 * 1024 * 1024),
      maxRequestBytes: Number(process.env.MAX_REQUEST_BYTES || 1024 * 1024) });
    const port = Number(process.env.PORT || 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
    server.on('error', () => { console.error('Unable to listen'); process.exitCode = 1; });
    server.listen(port, process.env.HOST || '0.0.0.0', () => console.log(`Listening on port ${port}`));
    process.on('SIGHUP', () => {
      try { server.replaceAccessKeys(readConfig()); console.log('Access configuration reloaded'); }
      catch { console.error('Access configuration reload rejected; previous configuration retained'); }
    });
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close());
  } catch {
    // Parser/fetch errors may contain credentials. Only fixed messages are logged.
    console.error('Startup failed: check the AppLovin Report and Management Keys, access configuration and server settings');
    process.exitCode = 1;
  }
}
