import { IMPRESSION_COLUMNS, OPTIONAL_IMPRESSION_COLUMNS, OPTIONAL_USER_LEVEL_COLUMNS, ProxyError, USER_LEVEL_COLUMNS, pair, rowAllowed } from './policy.js';

// Locate values in already-validated JSON. Kept rows retain their original bytes,
// including large integer IDs, decimal precision, unknown fields and whitespace.
function valueEnd(text, start) {
  let i = start;
  if (text[i] === '"') {
    for (i++; i < text.length; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === '"') return i + 1;
    }
  }
  if (text[i] === '[' || text[i] === '{') {
    let depth = 0;
    for (; i < text.length; i++) {
      if (text[i] === '"') { i = valueEnd(text, i) - 1; continue; }
      if (text[i] === '[' || text[i] === '{') depth++;
      if ((text[i] === ']' || text[i] === '}') && --depth === 0) return i + 1;
    }
  }
  while (i < text.length && !/[\s,}\]]/.test(text[i])) i++;
  return i;
}
const skip = (text, start) => { while (/\s/.test(text[start] || '') && start < text.length) start++; return start; };

function objectFields(text, start) {
  const fields = new Map();
  let i = skip(text, start + 1);
  while (text[i] !== '}') {
    const end = valueEnd(text, i);
    const name = JSON.parse(text.slice(i, end));
    i = skip(text, skip(text, end) + 1);
    const next = valueEnd(text, i);
    if (fields.has(name)) throw new ProxyError(502, 'Ambiguous upstream response');
    fields.set(name, [i, next]);
    i = skip(text, next);
    if (text[i] === ',') i = skip(text, i + 1);
  }
  return fields;
}

function filterJson(body, scope) {
  const text = body.toString('utf8');
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new ProxyError(502, 'Invalid upstream JSON'); }
  // The native report envelope is an object whose rows are in `results`.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.results)) {
    throw new ProxyError(502, 'Cannot verify upstream app scope');
  }
  const fields = objectFields(text, skip(text, 0));
  const rows = parsed.results, bounds = fields.get('results'), countBounds = fields.get('count');
  const keep = rows.map(row => rowAllowed(row, scope));
  const raw = [];
  let i = skip(text, bounds[0] + 1);
  for (let index = 0; index < rows.length; index++) {
    // Kept rows are returned as their original bytes. A row that repeats a field
    // could be read differently by another JSON parser, so it is refused.
    objectFields(text, i);
    const end = valueEnd(text, i);
    if (keep[index]) {
      raw.push(text.slice(i, end));
    }
    i = skip(text, end);
    if (text[i] === ',') {
      i = skip(text, i + 1);
    }
  }
  if (raw.length === rows.length) {
    return body;
  }
  const edits = [[bounds[0], bounds[1], `[${raw.join(',')}]`]];
  if (countBounds && typeof parsed.count === 'number') edits.push([...countBounds, String(raw.length)]);
  let result = text;
  for (const [from, to, value] of edits.sort((a, b) => b[0] - a[0])) result = result.slice(0, from) + value + result.slice(to);
  return Buffer.from(result);
}

// GET /mediation/v1/ad_units returns a JSON array of ad units. Units of other apps are dropped.
export function filterAdUnits(body, scope) {
  const units = parseJson(body);
  if (!Array.isArray(units)) throw new ProxyError(502, 'Cannot verify upstream app scope');
  const kept = units.filter(unit => typeof unit?.platform === 'string' && typeof unit?.package_name === 'string' && scope.pairs.has(pair(unit)));
  return kept.length === units.length ? body : Buffer.from(JSON.stringify(kept));
}

// The owning app of one ad unit, from AppLovin's ad unit summary.
export function adUnitOwner(body) {
  const unit = parseJson(body);
  if (typeof unit?.platform !== 'string' || typeof unit?.package_name !== 'string') throw new ProxyError(502, 'Cannot verify ad unit app');
  return unit;
}

// The ad unit update body is forwarded unchanged, but its identity fields must name the
// ad unit in the path and its owning app. Otherwise a key could update, through an
// in-scope path, an ad unit of an app outside its scope. Only a single JSON object with
// unambiguous top-level fields is accepted: a repeated field, or one re-spelled
// (ID, Package-Name, ...), could be read differently by AppLovin.
const IDENTITY_FIELDS = new Map([['id', 'id'], ['platform', 'platform'], ['packagename', 'package_name']]);

export function verifyAdUnitUpdate(body, adUnitId, owner) {
  const text = body.toString('utf8');
  let update;
  try { update = JSON.parse(text); } catch { throw new ProxyError(400, 'Ad unit update must be a JSON object'); }
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    throw new ProxyError(400, 'Ad unit update must be a JSON object');
  }
  let names;
  try { names = [...objectFields(text, skip(text, 0)).keys()]; } catch {
    throw new ProxyError(400, 'Ad unit update repeats a field');
  }
  for (const name of names) {
    const exact = IDENTITY_FIELDS.get(name.toLowerCase().replace(/[^a-z0-9]/g, ''));
    if (exact !== undefined && exact !== name) throw new ProxyError(400, `Ad unit update spells ${exact} as ${name}`);
  }
  if ((update.id !== undefined && (typeof update.id !== 'string' || update.id.toLowerCase() !== adUnitId.toLowerCase())) ||
      (update.package_name !== undefined && update.package_name !== owner.package_name) ||
      (update.platform !== undefined && (typeof update.platform !== 'string' || update.platform.toLowerCase() !== owner.platform.toLowerCase()))) {
    throw new ProxyError(403, 'Ad unit update names another ad unit or app');
  }
}

function parseJson(body) {
  try { return JSON.parse(body.toString('utf8')); } catch { throw new ProxyError(502, 'Invalid upstream JSON'); }
}

// RFC 4180 records, including quoted commas, escaped quotes and embedded CR/LF.
// Keep the original record slices; filtering never rewrites CSV field values.
function csvRecords(text) {
  const records = [];
  let start = 0, field = '', fields = [], quoted = false, afterQuote = false;
  const finish = end => { records.push({ fields: [...fields, field], raw: text.slice(start, end) }); start = end; field = ''; fields = []; afterQuote = false; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (i === 0 && ch === '\uFEFF') continue;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') { quoted = false; afterQuote = true; }
      else field += ch;
    } else if (ch === '"' && field === '' && !afterQuote) quoted = true;
    else if (ch === ',') { fields.push(field); field = ''; afterQuote = false; }
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      finish(i + 1);
    } else {
      if (afterQuote || ch === '"') throw new ProxyError(502, 'Invalid upstream CSV');
      field += ch;
    }
  }
  if (quoted) throw new ProxyError(502, 'Incomplete upstream CSV');
  if (start < text.length) finish(text.length);
  return records;
}

function filterCsv(body, scope) {
  const records = csvRecords(body.toString('utf8'));
  if (!records.length) return body;
  const columns = records[0].fields.map((f, i) => (i === 0 ? f.replace(/^\uFEFF/, '') : f).toLowerCase());
  if (new Set(columns).size !== columns.length) throw new ProxyError(502, 'Ambiguous upstream CSV');
  const packageIndex = columns.indexOf('package_name');
  const platformIndex = columns.indexOf('platform');
  if (packageIndex < 0 || platformIndex < 0) {
    throw new ProxyError(502, 'Upstream app identity missing');
  }
  const kept = [records[0].raw];
  for (const record of records.slice(1)) {
    if (record.fields.length !== columns.length) throw new ProxyError(502, 'Invalid upstream CSV row');
    if (rowAllowed({ package_name: record.fields[packageIndex], platform: record.fields[platformIndex] }, scope)) kept.push(record.raw);
  }
  return kept.length === records.length ? body : Buffer.from(kept.join(''));
}

export function filterResponse(body, contentType, scope) {
  if (!body.length) {
    return body;
  }
  if (/json/i.test(contentType)) {
    return filterJson(body, scope);
  }
  if (/csv/i.test(contentType)) {
    return filterCsv(body, scope);
  }
  throw new ProxyError(502, 'Cannot verify upstream response format');
}

// AppLovin returns the user-level report as a signed download link. Only HTTPS links
// into AppLovin's export bucket are fetched; the link itself is never returned to the caller.
// AppLovin moved the bucket from S3 to Google Cloud Storage. storage.googleapis.com
// serves every GCS bucket, so there the bucket is pinned by the path prefix.
const USER_LEVEL_DOWNLOAD_LOCATIONS = [
  { host: 'storage.googleapis.com', path: '/applovin-externalreports/' },
  { host: 'applovin-externalreports.s3.amazonaws.com', path: '/' },
];

function strictText(body) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    throw new ProxyError(502, 'Upstream response is not valid UTF-8');
  }
}

export function userLevelLink(body) {
  const text = strictText(body);
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new ProxyError(502, 'Invalid upstream JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.status !== 200 || typeof parsed.ad_revenue_report_url !== 'string') {
    throw new ProxyError(502, 'Unexpected user-level report response');
  }
  objectFields(text, skip(text, 0));
  let url;
  try {
    url = new URL(parsed.ad_revenue_report_url);
  } catch {
    throw new ProxyError(502, 'Unexpected user-level report location');
  }
  const allowed = USER_LEVEL_DOWNLOAD_LOCATIONS.some(({ host, path }) => url.hostname === host && url.pathname.startsWith(path));
  if (url.protocol !== 'https:' || !allowed || url.port || url.username || url.password) {
    throw new ProxyError(502, 'Unexpected user-level report location');
  }
  return url.href;
}

function csvField(value) {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

const REVENUE = /^-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/;
// AppLovin's impression timestamps, e.g. 2019-07-29 15:53:07.39 (fraction length varies).
const IMPRESSION_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,9})?$/;

// The downloaded CSV must have exactly the known columns of the requested mode, and every
// row must belong to one of the key's approved ad units. Otherwise nothing is returned.
// Only the configured columns of that mode are written to the response.
export function userLevelCsv(body, settings, impressions = false) {
  const records = csvRecords(strictText(body));
  if (!records.length) {
    throw new ProxyError(502, 'Empty user-level report');
  }
  let header, required, optional, columns;
  if (impressions) {
    // AppLovin's impression example header has a space before "Ad Placement".
    header = records[0].fields.map(field => field.trim().toLowerCase());
    required = IMPRESSION_COLUMNS;
    optional = OPTIONAL_IMPRESSION_COLUMNS;
    columns = settings.impressionColumns;
  } else {
    header = records[0].fields.map(field => field.toLowerCase());
    required = USER_LEVEL_COLUMNS;
    optional = OPTIONAL_USER_LEVEL_COLUMNS;
    columns = settings.columns;
  }
  const lower = column => column.toLowerCase();
  const known = [...required, ...optional].map(lower);
  if (new Set(header).size !== header.length || header.some(column => !known.includes(column)) ||
      required.some(column => !header.includes(lower(column)))) {
    throw new ProxyError(502, 'Unexpected user-level report columns');
  }
  if (columns.some(column => !header.includes(lower(column)))) {
    throw new ProxyError(502, 'Configured column missing from user-level report');
  }
  const index = column => header.indexOf(lower(column));
  const unit = index('Ad Unit ID'), revenue = index('Revenue'), count = index('Impressions'), time = index('Date');
  const picked = columns.map(index);
  const lines = [columns.map(csvField).join(',')];
  for (const { fields } of records.slice(1)) {
    if (fields.length !== header.length) {
      throw new ProxyError(502, 'Invalid upstream CSV row');
    }
    if (!settings.adUnitIds.has(fields[unit])) {
      throw new ProxyError(502, 'User-level report row outside key scope');
    }
    let valid = REVENUE.test(fields[revenue]);
    if (impressions) {
      valid = valid && IMPRESSION_TIME.test(fields[time]);
    } else {
      valid = valid && /^\d+$/.test(fields[count]);
    }
    if (!valid) {
      throw new ProxyError(502, 'Invalid user-level report row');
    }
    lines.push(picked.map(i => csvField(fields[i])).join(','));
  }
  return Buffer.from(lines.join('\n') + '\n');
}

export function leaksCredential(value, secrets) {
  let text = String(value);
  for (let i = 0; i < 3; i++) {
    if (secrets.some(secret => text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1)))) return true;
    const unescaped = text.replace(/\\u([\da-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/\\\//g, '/');
    const decoded = unescaped.replace(/(?:%[\da-f]{2})+/gi, encoded => {
      try { return decodeURIComponent(encoded); } catch { return encoded; }
    });
    if (decoded === text) break;
    text = decoded;
  }
  return secrets.some(secret => text.includes(secret));
}
