import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DEFAULT_COUNT = 20;
const MAX_COUNT = 100;
const DEFAULT_TIMEOUT_MS = 15_000;
const MUTATION_PREFIX = "runtime-validation";

function requiredString(env, name) {
  const value = String(env[name] ?? "").trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function positiveInteger(raw, fallback, max, name) {
  if (raw == null || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer from 1 through ${max}.`);
  }
  return value;
}

function normalizeLoopbackBase(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("RUNTIME_VALIDATION_API_BASE must be a local http(s) API URL.");
  }
  const host = url.hostname.toLowerCase();
  if (!(["127.0.0.1", "localhost", "[::1]"].includes(host)) || !["http:", "https:"].includes(url.protocol)) {
    throw new Error("RUNTIME_VALIDATION_API_BASE must use a loopback host (localhost, 127.0.0.1, or ::1).");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("RUNTIME_VALIDATION_API_BASE cannot include credentials, query, or fragment data.");
  }
  return url.toString().replace(/\/$/, "");
}

export function resolveSalesValidationConfig({ env = process.env } = {}) {
  if (String(env.RUNTIME_VALIDATION_TARGET ?? "").trim().toLowerCase() !== "nonproduction") {
    throw new Error("Set RUNTIME_VALIDATION_TARGET=nonproduction to confirm this run targets an isolated nonproduction Cosmos database.");
  }
  const apiBase = normalizeLoopbackBase(requiredString(env, "RUNTIME_VALIDATION_API_BASE"));
  const fixtureFile = String(env.RUNTIME_VALIDATION_FIXTURES_FILE ?? "").trim();
  const hasFixtureFile = Boolean(fixtureFile);
  let fixtures;
  if (fixtureFile) {
    let rows;
    try { rows = JSON.parse(readFileSync(fixtureFile, "utf8")); }
    catch { throw new Error("RUNTIME_VALIDATION_FIXTURES_FILE must point to a readable JSON array of nonproduction fixture credentials."); }
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_COUNT) {
      throw new Error(`RUNTIME_VALIDATION_FIXTURES_FILE must contain 1 through ${MAX_COUNT} user fixtures.`);
    }
    fixtures = rows.map((row, index) => {
      const cookie = String(row?.cookie ?? "").trim();
      const csrfToken = String(row?.csrfToken ?? "").trim();
      const lotId = String(row?.lotId ?? "").trim();
      if (!cookie || !csrfToken || !/^[A-Za-z0-9:_-]{1,128}$/.test(lotId)
        || /[\r\n]/.test(cookie) || /[\r\n]/.test(csrfToken)) {
        throw new Error(`Fixture entry ${index + 1} requires a session cookie, CSRF token, and simple lot identifier.`);
      }
      return { cookie, csrfToken, lotId };
    });
  } else {
    const cookie = requiredString(env, "RUNTIME_VALIDATION_SESSION_COOKIE");
    const csrfToken = requiredString(env, "RUNTIME_VALIDATION_CSRF_TOKEN");
    const lotId = requiredString(env, "RUNTIME_VALIDATION_LOT_ID");
    if (!/^[A-Za-z0-9:_-]{1,128}$/.test(lotId)) throw new Error("RUNTIME_VALIDATION_LOT_ID must be a simple lot identifier.");
    if (/[\r\n]/.test(cookie) || /[\r\n]/.test(csrfToken)) throw new Error("Session and CSRF values cannot contain line breaks.");
    fixtures = [{ cookie, csrfToken, lotId }];
  }
  const count = positiveInteger(env.RUNTIME_VALIDATION_COUNT, hasFixtureFile ? fixtures.length : DEFAULT_COUNT, MAX_COUNT, "RUNTIME_VALIDATION_COUNT");
  if (hasFixtureFile && count !== fixtures.length) {
    throw new Error("With a fixture file, RUNTIME_VALIDATION_COUNT must equal the fixture count (one request per user).");
  }
  return {
    apiBase,
    ...fixtures[0],
    fixtures,
    count,
    timeoutMs: positiveInteger(env.RUNTIME_VALIDATION_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 60_000, "RUNTIME_VALIDATION_TIMEOUT_MS")
  };
}

function routeUrl(apiBase, lotId) {
  return `${apiBase}/api/lots/${encodeURIComponent(lotId)}/sales`;
}

async function requestJson(fetchImpl, url, { method = "GET", headers, body, timeoutMs }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method,
      headers,
      redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal
    });
    let data = null;
    try { data = await response.json(); } catch (error) { console.warn("Sales validation response could not be decoded", { status: response.status, errorType: error instanceof Error ? error.name : typeof error }); }
    return { status: response.status, ok: response.ok, data };
  } finally {
    clearTimeout(timeout);
  }
}

function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function createSalesValidationClient(config, fetchImpl) {
  return (fixture, { saleId, method, body } = {}) => {
    const url = routeUrl(config.apiBase, fixture.lotId);
    return requestJson(fetchImpl, saleId == null ? url : `${url}/${encodeURIComponent(saleId)}`, {
      method,
      headers: {
        "content-type": "application/json",
        cookie: fixture.cookie,
        "x-csrf-token": fixture.csrfToken
      },
      timeoutMs: config.timeoutMs,
      body
    });
  };
}

function groupAttemptsByFixture(attempts) {
  const grouped = new Map();
  for (const attempt of attempts) {
    const fixture = attempt.fixture;
    const key = `${fixture.cookie}\u0000${fixture.lotId}`;
    const group = grouped.get(key) ?? { fixture, attempts: [] };
    group.attempts.push(attempt);
    grouped.set(key, group);
  }
  return grouped;
}

function listedSales(result) {
  return result.ok && Array.isArray(result.data?.sales)
    ? new Map(result.data.sales.map((sale) => [String(sale?.id ?? ""), sale]))
    : null;
}

async function createSales(request, attempts) {
  const durations = [];
  let created = 0;
  await Promise.all(attempts.map(async ({ id, mutationId, fixture }) => {
    const started = Date.now();
    try {
      const result = await request(fixture, {
        method: "POST",
        body: {
          sale: { id, type: "wheel", quantity: 0, packsCount: 0, price: 0, date: new Date().toISOString().slice(0, 10) },
          mutationId
        }
      });
      durations.push(Date.now() - started);
      if (result.ok && result.data?.ok === true && String(result.data?.sale?.id) === id) created += 1;
    } catch {
      durations.push(Date.now() - started);
    }
  }));
  return { created, durations };
}

async function verifySales(request, grouped) {
  const listedById = new Map();
  let verificationStatus = 0;
  for (const { fixture, attempts: groupAttempts } of grouped.values()) {
    try {
      const result = await request(fixture);
      verificationStatus = result.status;
      const sales = listedSales(result);
      for (const { id } of groupAttempts) listedById.set(id, sales?.has(id) ?? false);
    } catch {
      for (const { id } of groupAttempts) listedById.set(id, false);
    }
  }
  return { listedById, verificationStatus };
}

async function deleteListedSales(request, fixture, groupAttempts, currentById) {
  let cleaned = 0;
  let cleanupFailed = 0;
  for (const { id } of groupAttempts) {
    const sale = currentById.get(id);
    if (!sale) continue;
    try {
      const result = await request(fixture, {
        saleId: id,
        method: "DELETE",
        body: { mutationId: `${id}-cleanup`, ...(Number.isSafeInteger(sale.version) ? { baseVersion: sale.version } : {}) }
      });
      if (result.ok && result.data?.ok === true) cleaned += 1;
      else cleanupFailed += 1;
    } catch {
      cleanupFailed += 1;
    }
  }
  return { cleaned, cleanupFailed };
}

async function cleanupSales(request, grouped) {
  let cleaned = 0;
  let cleanupFailed = 0;
  // Re-read before cleanup so a response lost after commit is still recoverable.
  for (const { fixture, attempts: groupAttempts } of grouped.values()) {
    let currentById;
    try {
      currentById = listedSales(await request(fixture));
      if (!currentById) {
        cleanupFailed += groupAttempts.length;
        continue;
      }
    } catch {
      cleanupFailed += groupAttempts.length;
      continue;
    }
    const result = await deleteListedSales(request, fixture, groupAttempts, currentById);
    cleaned += result.cleaned;
    cleanupFailed += result.cleanupFailed;
  }
  return { cleaned, cleanupFailed };
}

export async function runSalesValidation({ config, fetchImpl = globalThis.fetch, idPrefix = `${MUTATION_PREFIX}-${randomUUID()}` }) {
  if (!config || typeof fetchImpl !== "function") throw new Error("A validated config and fetch implementation are required.");
  const request = createSalesValidationClient(config, fetchImpl);
  const attempts = Array.from(Array(config.count).keys(), index => ({
    id: `${idPrefix}-${index + 1}`,
    mutationId: `${idPrefix}-mutation-${index + 1}`,
    fixture: config.fixtures?.[index] ?? config
  }));
  const startedAt = Date.now();
  const { created, durations } = await createSales(request, attempts);
  const grouped = groupAttemptsByFixture(attempts);
  const { listedById, verificationStatus } = await verifySales(request, grouped);
  const verified = attempts.filter(({ id }) => listedById.get(id)).length;
  const failed = attempts.length - verified;
  const { cleaned, cleanupFailed } = await cleanupSales(request, grouped);

  return {
    requested: config.count,
    created,
    verified,
    cleaned,
    failed,
    cleanupFailed,
    verificationStatus,
    elapsedMs: Date.now() - startedAt,
    requestLatencyMs: { p50: percentile(durations, 0.5), p95: percentile(durations, 0.95), max: Math.max(0, ...durations) }
  };
}

async function main() {
  const config = resolveSalesValidationConfig();
  const summary = await runSalesValidation({ config });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (summary.failed || summary.cleanupFailed || summary.created !== config.count || summary.verified !== config.count || summary.cleaned !== summary.created) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${String(error?.message ?? "Validation could not start.")}\n`);
    process.exitCode = 1;
  });
}
