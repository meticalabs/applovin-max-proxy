import { createHash } from 'node:crypto';

const PACKAGE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PLATFORMS = new Set(['android', 'ios', 'fireos']);
const REPORT_GRANT = 'GET /maxReport';
const USER_LEVEL_GRANT = 'GET /max/userAdRevenueReport';
// Ad Unit Management API (o.applovin.com/mediation/v1) operations. {id} is an ad unit ID.
export const MEDIATION_GRANTS = ['GET /mediation/v1/ad_units', 'GET /mediation/v1/ad_unit/{id}',
  'POST /mediation/v1/ad_unit/{id}', 'GET /mediation/v1/ad_unit_experiment/{id}'];
const GRANTS = [REPORT_GRANT, USER_LEVEL_GRANT, ...MEDIATION_GRANTS];
const DEFAULT_LIMITS = { reporting: { requests: 600, window_seconds: 3600 }, mediation: { requests: 1000, window_seconds: 3600 } };
// Columns of AppLovin's aggregated (per user) user-level ad revenue CSV.
export const USER_LEVEL_COLUMNS = ['Ad Unit ID', 'Placement', 'IDFA', 'IDFV', 'User Id', 'Impressions', 'Revenue'];
// AppLovin added Waterfall to the aggregated CSV (seen December 2026); older files lack it.
export const OPTIONAL_USER_LEVEL_COLUMNS = ['Waterfall'];
// Columns of the impression-level (aggregated=false) CSV, as in AppLovin's example header.
export const IMPRESSION_COLUMNS = ['Date', 'Ad Unit ID', 'Ad Unit Name', 'Waterfall', 'Ad Format', 'Placement', 'Country',
  'Device Type', 'IDFA', 'IDFV', 'User ID', 'Revenue', 'Ad Placement'];
// Listed in AppLovin's field table for impression-level reports, but not in its example header.
export const OPTIONAL_IMPRESSION_COLUMNS = ['Network', 'Custom Data'];
export const AD_UNIT = /^[A-Za-z0-9]{8,64}$/;
const isPlainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
export const pair = app => `${app.platform.toLowerCase()}\0${app.package_name}`;

export class ProxyError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    Object.assign(this, { status, headers });
  }
}

export function validateAccessKeys(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Access keys must be an object');
  }
  return new Map(Object.entries(config).map(([key, entry]) => {
    if (!key.trim() || key !== key.trim() || !entry || Array.isArray(entry) || !Array.isArray(entry.apps) || !entry.apps.length ||
        entry.apps.some(app => !app || !PLATFORMS.has(app.platform) || typeof app.package_name !== 'string' || !PACKAGE.test(app.package_name))) {
      throw new Error('Each key needs explicit platform/package_name app pairs');
    }
    if (key === 'replace-with-a-random-proxy-key') throw new Error('Replace the example proxy key');
    if (key.length < 32) throw new Error('Proxy key must be at least 32 characters');
    if (Object.keys(entry).some(field => !['label', 'apps', 'endpoints', 'rate_limits', 'revoked', 'expires_at', 'user_level_report'].includes(field))) throw new Error('Unknown access key field');
    if (entry.apps.some(app => Object.keys(app).some(field => !['platform', 'package_name'].includes(field)))) throw new Error('Unknown app field');
    if (entry.rate_limits !== undefined && (!isPlainObject(entry.rate_limits) ||
        Object.entries(entry.rate_limits).some(([group, limit]) => !Object.hasOwn(DEFAULT_LIMITS, group) || !isPlainObject(limit)))) throw new Error('Invalid rate limit');
    if (!Array.isArray(entry.endpoints) || !entry.endpoints.length) throw new Error('Endpoint permissions required');
    if (entry.endpoints.some(rule => !GRANTS.includes(rule))) {
      throw new Error(`Only these endpoints can be granted: ${GRANTS.join(', ')}`);
    }
    let userLevel;
    if (entry.endpoints.includes(USER_LEVEL_GRANT)) {
      userLevel = userLevelSettings(entry);
    } else if (entry.user_level_report !== undefined) {
      throw new Error('user_level_report needs the GET /max/userAdRevenueReport grant');
    }
    if (entry.revoked !== undefined && typeof entry.revoked !== 'boolean') throw new Error('Invalid revoked flag');
    // A readable name for the audit log; without one, a short hash of the key is used.
    if (entry.label !== undefined && (typeof entry.label !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(entry.label))) {
      throw new Error('label must be 1-64 letters, digits, spaces, dots, dashes or underscores');
    }
    if (entry.expires_at !== undefined && (typeof entry.expires_at !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(entry.expires_at))) throw new Error('Expiry must include a timezone');
    const writtenExpiryDate = entry.expires_at?.slice(0, 10);
    if (writtenExpiryDate !== undefined && new Date(writtenExpiryDate).toJSON()?.slice(0, 10) !== writtenExpiryDate) throw new Error('Expiry date does not exist');
    const expiresAt = entry.expires_at === undefined ? Infinity : Date.parse(entry.expires_at);
    if (!Number.isFinite(expiresAt) && expiresAt !== Infinity) throw new Error('Invalid expiry');
    const limits = {};
    for (const [group, fallback] of Object.entries(DEFAULT_LIMITS)) {
      const limit = entry.rate_limits?.[group] ?? fallback;
      if (!Number.isSafeInteger(limit.requests) || limit.requests < 1 ||
          !Number.isSafeInteger(limit.window_seconds) || limit.window_seconds < 1) throw new Error('Invalid rate limit');
      limits[group] = { group, requests: limit.requests, windowMs: limit.window_seconds * 1000 };
    }
    const label = entry.label ?? `key-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
    return [key, { label, apps: entry.apps.map(app => ({ platform: app.platform, package_name: app.package_name })),
      endpoints: new Set(entry.endpoints), userLevel, mediation: MEDIATION_GRANTS.some(grant => entry.endpoints.includes(grant)),
      revoked: entry.revoked === true, expiresAt, limits,
      pairs: new Set(entry.apps.map(pair)) }];
  }));
}

// The user-level report is off unless the key has a section for the app, or a list with
// one section per app. Returns the checked sections by app pair.
function userLevelSettings(entry) {
  const sections = Array.isArray(entry.user_level_report) ? entry.user_level_report : [entry.user_level_report];
  if (!sections.length) throw new Error('user_level_report must cover at least one app');
  const byApp = new Map();
  const unitIds = new Set();
  for (const section of sections) {
    const settings = userLevelSection(entry, section);
    if (byApp.has(pair(settings))) throw new Error('user_level_report covers the same app twice');
    // An ad unit belongs to one app, so a repeated ID is a copy mistake that would let one
    // app's section approve another app's rows.
    for (const unit of settings.adUnitIds) {
      if (unitIds.has(unit)) throw new Error('user_level_report lists an ad unit ID under two apps');
      unitIds.add(unit);
    }
    byApp.set(pair(settings), settings);
  }
  return byApp;
}

// One section names one of the key's own app pairs, the approved ad unit IDs of that app,
// and the CSV columns the consumer may receive.
function userLevelSection(entry, settings) {
  if (!isPlainObject(settings) || Object.keys(settings).some(field => !['app', 'ad_unit_ids', 'columns', 'impression_columns'].includes(field))) {
    throw new Error('GET /max/userAdRevenueReport needs a user_level_report section');
  }
  const { app, ad_unit_ids: units, columns, impression_columns: impressionColumns } = settings;
  if (!isPlainObject(app) || Object.keys(app).length !== 2 ||
      !entry.apps.some(known => known.platform === app.platform && known.package_name === app.package_name)) {
    throw new Error('user_level_report.app must be one of the key\'s app pairs');
  }
  if (!Array.isArray(units) || !units.length || units.some(unit => typeof unit !== 'string' || !AD_UNIT.test(unit)) || new Set(units).size !== units.length) {
    throw new Error('user_level_report.ad_unit_ids must list the approved ad unit IDs');
  }
  const known = [...USER_LEVEL_COLUMNS, ...OPTIONAL_USER_LEVEL_COLUMNS];
  if (!Array.isArray(columns) || !columns.includes('Ad Unit ID') || columns.some(column => !known.includes(column)) ||
      new Set(columns).size !== columns.length) {
    throw new Error('user_level_report.columns must list known columns, including Ad Unit ID');
  }
  // Impression-level rows (aggregated=false) are a separate permission: only keys that list
  // the impression columns they may receive can request them.
  const impressionKnown = [...IMPRESSION_COLUMNS, ...OPTIONAL_IMPRESSION_COLUMNS];
  if (impressionColumns !== undefined && (!Array.isArray(impressionColumns) || !impressionColumns.includes('Ad Unit ID') ||
      impressionColumns.some(column => !impressionKnown.includes(column)) || new Set(impressionColumns).size !== impressionColumns.length)) {
    throw new Error('user_level_report.impression_columns must list known impression columns, including Ad Unit ID');
  }
  return { platform: app.platform, package_name: app.package_name, adUnitIds: new Set(units), columns: [...columns],
    impressionColumns: impressionColumns && [...impressionColumns] };
}

const NAME = /^[a-z][a-z0-9_]*$/;
const RAW_VALUE = /^(?:[A-Za-z0-9\-._~!'()*+,:]|%[0-9A-Fa-f]{2})*$/;

export function parseTarget(target, basePath) {
  if (!target.startsWith('/') || target.startsWith('//') || /[\\#\x00-\x20\x7f]/.test(target)) {
    throw new ProxyError(400, 'Invalid request target');
  }
  const split = target.indexOf('?');
  const rawPath = split < 0 ? target : target.slice(0, split);
  if (basePath && !rawPath.startsWith(`${basePath}/`)) {
    throw new ProxyError(404, 'Not found');
  }
  // The path is compared literally; only the exact allowlisted spelling is served.
  const path = rawPath.slice(basePath.length);
  const raw = split < 0 ? '' : target.slice(split + 1);
  // Every query piece must be a plain name=value pair with a lowercase name and a
  // percent-encoded value. Anything else is rejected rather than interpreted.
  const query = new Map();
  const rawPairs = [];
  for (const piece of raw ? raw.split('&') : []) {
    const equals = piece.indexOf('=');
    if (equals < 0 || !NAME.test(piece.slice(0, equals)) || !RAW_VALUE.test(piece.slice(equals + 1))) {
      throw new ProxyError(400, 'Invalid query parameter');
    }
    const name = piece.slice(0, equals);
    if (query.has(name)) {
      throw new ProxyError(400, 'Duplicate query parameter');
    }
    let value;
    try {
      value = decodeURIComponent(piece.slice(equals + 1).replace(/\+/g, ' '));
    } catch {
      throw new ProxyError(400, 'Invalid query parameter encoding');
    }
    if (/[\x00-\x1f\x7f]/.test(value)) {
      throw new ProxyError(400, 'Invalid query parameter encoding');
    }
    query.set(name, value);
    rawPairs.push([name, piece.slice(equals + 1)]);
  }
  return { path, query, rawPairs };
}

// Documented /maxReport parameters (AppLovin Revenue Reporting API) with fixed
// value formats. filter_<column> and sort_<column> are patterned; `having` comes
// from the partner specification and, like filter values, is passed as text.
const REPORT_VALUES = {
  start: /^\d{4}-\d{2}-\d{2}$/,
  end: /^\d{4}-\d{2}-\d{2}$/,
  format: /^(?:json|csv)$/,
  limit: /^\d{1,9}$/,
  offset: /^\d{1,9}$/,
  not_zero: /^[01]$/,
};
const COLUMN = /^[a-z][a-z0-9_]*$/;

export function reportingQuery(permission, query) {
  const parts = [];
  const add = (name, value) => parts.push(`${name}=${encodeURIComponent(value)}`);
  const columns = query.get('columns')?.split(',');
  if (!columns || columns.some(column => !COLUMN.test(column)) || !columns.includes('package_name') || !columns.includes('platform')) {
    throw new ProxyError(400, 'columns must list package_name and platform');
  }
  const parseFilter = (name, values, normalize = x => x) => {
    if (!query.has(name)) {
      return null;
    }
    const list = query.get(name).split(',').map(normalize);
    if (list.some(value => !value || !values.has(value))) {
      throw new ProxyError(403, 'App outside key scope');
    }
    return [...new Set(list)];
  };
  const platforms = parseFilter('filter_platform', new Set(permission.apps.map(a => a.platform)), x => x.toLowerCase());
  const packages = parseFilter('filter_package_name', new Set(permission.apps.map(a => a.package_name)));
  if (platforms && packages && platforms.some(platform => packages.some(package_name => !permission.pairs.has(pair({ platform, package_name }))))) {
    throw new ProxyError(403, 'Platform/package pair outside key scope');
  }
  const apps = permission.apps.filter(a => (!platforms || platforms.includes(a.platform)) && (!packages || packages.includes(a.package_name)));
  if (!apps.length) {
    throw new ProxyError(403, 'App outside key scope');
  }

  // Keep the client's parameter order: AppLovin applies sort_<column> in query order.
  for (const [name, value] of query) {
    if (name === 'api_key') {
      continue;
    } else if (name === 'columns') {
      add(name, columns.join(','));
    } else if (name === 'filter_platform') {
      add(name, platforms.join(','));
    } else if (name === 'filter_package_name') {
      add(name, packages.join(','));
    } else if (Object.hasOwn(REPORT_VALUES, name)) {
      if (!REPORT_VALUES[name].test(value)) {
        throw new ProxyError(400, `Invalid ${name} value`);
      }
      add(name, value);
    } else if (/^sort_[a-z][a-z0-9_]*$/.test(name)) {
      if (!/^(?:ASC|DESC)$/i.test(value)) {
        throw new ProxyError(400, `Invalid ${name} value`);
      }
      add(name, value);
    } else if (name === 'having' || /^filter_[a-z][a-z0-9_]*$/.test(name)) {
      add(name, value);
    } else {
      throw new ProxyError(400, 'Unsupported report parameter');
    }
  }
  if (!platforms) {
    add('filter_platform', [...new Set(apps.map(a => a.platform))].join(','));
  }
  if (!packages) {
    add('filter_package_name', [...new Set(apps.map(a => a.package_name))].join(','));
  }
  return { search: '?' + parts.join('&'), scope: { pairs: new Set(apps.map(pair)) } };
}

// Selects the section for the requested app. A key with one section may leave out
// platform and application; a key with several must name the app, so it is never guessed.
function selectUserLevelApp(sections, query) {
  const platform = query.get('platform'), application = query.get('application');
  if (sections.size > 1 && (platform === undefined || application === undefined)) {
    throw new ProxyError(400, 'platform and application are required for a key with several user-level apps');
  }
  const settings = [...sections.values()].find(known => (platform === undefined || platform === known.platform) &&
    (application === undefined || application === known.package_name));
  if (!settings) {
    throw new ProxyError(403, 'App outside key scope');
  }
  return settings;
}

// The user-level request is built only from the selected configured app and a checked
// date. The returned settings are that app's, for checking the downloaded file.
export function userLevelQuery(sections, query) {
  const settings = selectUserLevelApp(sections, query);
  for (const [name, value] of query) {
    if (['api_key', 'date', 'platform', 'application'].includes(name)) {
      continue;
    }
    if (name === 'aggregated') {
      if (value !== 'true' && value !== 'false') {
        throw new ProxyError(400, 'aggregated must be true or false');
      }
      if (value === 'false' && !settings.impressionColumns) {
        throw new ProxyError(403, 'Impression-level report outside key scope');
      }
    } else {
      throw new ProxyError(400, 'Unsupported report parameter');
    }
  }
  const date = query.get('date');
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date).toJSON()?.slice(0, 10) !== date) {
    throw new ProxyError(400, 'Invalid date value');
  }
  const impressions = query.get('aggregated') === 'false';
  return { settings, impressions, search: `?date=${date}&platform=${encodeURIComponent(settings.platform)}` +
    `&application=${encodeURIComponent(settings.package_name)}&aggregated=${String(!impressions)}` };
}

// Every returned row must name an approved platform/package pair. A row without
// both identity fields cannot be attributed to an app, so the response is refused.
export function rowAllowed(row, scope) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new ProxyError(502, 'Cannot verify upstream app scope');
  }
  if (typeof row.package_name !== 'string' || typeof row.platform !== 'string') {
    throw new ProxyError(502, 'Upstream app identity missing');
  }
  return scope.pairs.has(pair(row));
}

export function quotaLimiter(now = Date.now) {
  const buckets = new Map();
  // Each key has one bucket per group (reporting, mediation), counted independently.
  // A request may cost several units, e.g. an ad unit request that makes two AppLovin calls.
  return function consume(key, limit, units = 1) {
    const time = now();
    const id = `${limit.group ?? 'reporting'}\0${key}`;
    const queue = (buckets.get(id) || []).filter(t => t > time - limit.windowMs);
    buckets.set(id, queue);
    if (queue.length + units > limit.requests) {
      // Wait until enough of the oldest units have left the window.
      const freedAt = queue[Math.min(queue.length + units - limit.requests, queue.length) - 1] ?? time;
      throw new ProxyError(429, 'Proxy quota exceeded', {
        'Retry-After': String(Math.max(1, Math.ceil((freedAt + limit.windowMs - time) / 1000))), 'X-RateLimit-Remaining': '0',
      });
    }
    for (let i = 0; i < units; i++) queue.push(time);
    return String(limit.requests - queue.length);
  };
}

// Ad Unit Management routes. Only the four granted shapes are recognised; the ad unit
// ID in the path must look like a MAX ad unit ID, so it is safe to place in a URL.
export function mediationRoute(method, path) {
  if (path === '/mediation/v1/ad_units') {
    return { grant: `${method} ${path}`, upstreamPath: path, adUnitId: null, list: true };
  }
  const match = /^\/mediation\/v1\/(ad_unit|ad_unit_experiment)\/([^/]*)$/.exec(path);
  if (!match || !AD_UNIT.test(match[2])) {
    return null;
  }
  return { grant: `${method} /mediation/v1/${match[1]}/{id}`, upstreamPath: path, adUnitId: match[2], list: false };
}

// The forwarded mediation query is the client's own (already well-formed) query text,
// minus the proxy key. Values are not re-encoded, so `fields=a,b` reaches AppLovin as sent.
export function mediationQuery(rawPairs) {
  const kept = rawPairs.filter(([name]) => name !== 'api_key').map(([name, value]) => `${name}=${value}`);
  return kept.length ? `?${kept.join('&')}` : '';
}
