import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { openCdpSession, parseArgs, selectPage } from "./cdp.mjs";

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
]);

export function traceOptionsFromEnv(env = process.env) {
  return {
    includeQuery: env.BROWSER_TRACE_INCLUDE_QUERY === "true",
    captureHeaders: env.BROWSER_TRACE_CAPTURE_HEADERS === "true",
    captureBodies: env.BROWSER_TRACE_CAPTURE_BODIES === "true",
  };
}

export function stripUrlQuery(rawUrl, { includeQuery = false } = {}) {
  if (includeQuery) {
    return rawUrl;
  }

  try {
    const url = new URL(rawUrl);
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return String(rawUrl).split("?")[0].split("#")[0];
  }
}

export function isSensitiveHeader(name) {
  const normalized = String(name).toLowerCase();
  return (
    SENSITIVE_HEADER_NAMES.has(normalized) ||
    normalized.includes("token") ||
    normalized.includes("secret") ||
    normalized.includes("api-key")
  );
}

export function sanitizeHeaders(headers = {}, { captureHeaders = false } = {}) {
  if (!captureHeaders) {
    return undefined;
  }

  const sanitized = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    sanitized[name] = isSensitiveHeader(name) ? "[redacted]" : String(value);
  }
  return sanitized;
}

export function sanitizeRequestWillBeSent(params, options = {}) {
  const request = params.request ?? {};
  const output = {
    type: "request",
    requestId: params.requestId,
    method: request.method,
    url: stripUrlQuery(request.url ?? "", options),
    timestamp: params.wallTime ?? params.timestamp,
  };

  const headers = sanitizeHeaders(request.headers, options);
  if (headers) {
    output.headers = headers;
  }
  if (options.captureBodies && request.postData) {
    output.body = request.postData;
  }
  return output;
}

export function sanitizeResponseReceived(params, options = {}) {
  const response = params.response ?? {};
  const output = {
    type: "response",
    requestId: params.requestId,
    status: response.status,
    mimeType: response.mimeType,
    url: stripUrlQuery(response.url ?? "", options),
    timestamp: params.timestamp,
  };

  const headers = sanitizeHeaders(response.headers, options);
  if (headers) {
    output.headers = headers;
  }
  return output;
}

export function sanitizeConsoleEvent(params) {
  return {
    type: "console",
    level: params.type,
    timestamp: params.timestamp,
    args: (params.args ?? []).map((arg) => {
      if (Object.hasOwn(arg, "value")) {
        return arg.value;
      }
      return arg.description ?? arg.type ?? "";
    }),
  };
}

async function appendJsonLine(file, record) {
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(record)}\n`);
}

export async function collectTrace({
  endpoint,
  pattern,
  out,
  fetchImpl,
  WebSocketCtor,
  options = traceOptionsFromEnv(),
} = {}) {
  if (!out) {
    throw new Error("--out is required");
  }

  const page = await selectPage({ endpoint, pattern, fetchImpl });
  const session = await openCdpSession(page.webSocketDebuggerUrl, { WebSocketCtor });

  session.on("Network.requestWillBeSent", (params) => {
    void appendJsonLine(out, sanitizeRequestWillBeSent(params, options));
  });
  session.on("Network.responseReceived", (params) => {
    void appendJsonLine(out, sanitizeResponseReceived(params, options));
  });
  session.on("Runtime.consoleAPICalled", (params) => {
    void appendJsonLine(out, sanitizeConsoleEvent(params));
  });

  await session.send("Network.enable");
  await session.send("Runtime.enable");
  await appendJsonLine(out, {
    type: "trace-started",
    page: {
      id: page.id,
      title: page.title ?? "",
      url: stripUrlQuery(page.url ?? "", options),
    },
    timestamp: new Date().toISOString(),
  });

  await new Promise((resolve) => {
    const shutdown = () => {
      session.close();
      resolve();
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  });
}

export function parseTraceLines(text) {
  if (!text) return [];
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // skip malformed line
    }
  }
  return records;
}

export function isErrorRecord(record) {
  if (!record || typeof record !== "object") return false;
  if (record.type === "response" && Number(record.status) >= 400) {
    return true;
  }
  if (
    record.type === "request-failed" ||
    record.type === "network-error" ||
    record.type === "error" ||
    record.type === "pageerror" ||
    Boolean(record.errorText) ||
    record.failed === true
  ) {
    return true;
  }
  if (record.type === "console") {
    const level = String(record.level ?? "").toLowerCase();
    return level === "error" || level === "warning" || level === "warn";
  }
  return false;
}

function recordTextForFilter(record) {
  const parts = [];
  if (record.url) parts.push(String(record.url));
  if (record.errorText) parts.push(String(record.errorText));
  if (record.message) parts.push(String(record.message));
  if (Array.isArray(record.args)) {
    for (const arg of record.args) {
      parts.push(typeof arg === "string" ? arg : JSON.stringify(arg));
    }
  }
  return parts.join(" ");
}

export function filterTraceRecords(
  records,
  { errorsOnly = false, filter = "", limit = 0 } = {}
) {
  let result = records;
  if (errorsOnly) {
    result = result.filter(isErrorRecord);
  }
  if (filter) {
    const regex = new RegExp(filter, "i");
    result = result.filter((record) => regex.test(recordTextForFilter(record)));
  }
  if (limit > 0 && result.length > limit) {
    result = result.slice(-limit);
  }
  return result;
}

export function summarizeTraceRecords(records) {
  let requestCount = 0;
  let responseCount = 0;
  let failedCount = 0;
  let consoleErrors = 0;
  let consoleWarnings = 0;
  const buckets = { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0, other: 0 };
  const hosts = new Map();
  const errorEntries = [];

  for (const record of records) {
    if (record.type === "request") {
      requestCount += 1;
      if (record.url) {
        try {
          const host = new URL(record.url).host || record.url;
          hosts.set(host, (hosts.get(host) ?? 0) + 1);
        } catch {
          // ignore unparseable URL
        }
      }
    } else if (record.type === "response") {
      responseCount += 1;
      const status = Number(record.status);
      if (status >= 200 && status < 300) buckets["2xx"] += 1;
      else if (status >= 300 && status < 400) buckets["3xx"] += 1;
      else if (status >= 400 && status < 500) buckets["4xx"] += 1;
      else if (status >= 500 && status < 600) buckets["5xx"] += 1;
      else buckets.other += 1;
    } else if (
      record.type === "request-failed" ||
      record.type === "network-error" ||
      record.failed === true
    ) {
      failedCount += 1;
    } else if (record.type === "console") {
      const level = String(record.level ?? "").toLowerCase();
      if (level === "error") consoleErrors += 1;
      else if (level === "warning" || level === "warn") consoleWarnings += 1;
    }

    if (isErrorRecord(record)) {
      errorEntries.push(record);
    }
  }

  const lines = [];
  lines.push(
    `Requests: ${requestCount} (responses: ${responseCount}, failed: ${failedCount})`
  );
  const bucketParts = Object.entries(buckets)
    .filter(([, count]) => count > 0)
    .map(([k, count]) => `${k}=${count}`);
  lines.push(
    `Status buckets: ${bucketParts.length > 0 ? bucketParts.join(", ") : "none"}`
  );

  if (hosts.size > 0) {
    const topHosts = [...hosts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([host, count]) => `${host} (${count})`);
    lines.push(`Hosts: ${topHosts.join(", ")}`);
  }

  lines.push(
    `Console: ${consoleErrors} error(s), ${consoleWarnings} warning(s)`
  );

  if (errorEntries.length > 0) {
    lines.push(`Errors & warnings (${errorEntries.length}):`);
    for (const entry of errorEntries) {
      if (entry.type === "response") {
        lines.push(`  [HTTP ${entry.status}] ${entry.url ?? ""}`);
      } else if (entry.type === "console") {
        const msg = (entry.args ?? [])
          .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
          .join(" ");
        lines.push(`  [console.${entry.level}] ${msg}`);
      } else {
        const detail = entry.errorText ?? entry.message ?? entry.url ?? JSON.stringify(entry);
        lines.push(`  [${entry.type ?? "error"}] ${detail}`);
      }
    }
  }

  return lines.join("\n");
}

function parseDumpArgs(argv) {
  const opts = { file: "", errorsOnly: false, filter: "", limit: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--file") {
      opts.file = argv[++i] ?? "";
    } else if (arg === "--errors-only") {
      opts.errorsOnly = true;
    } else if (arg === "--filter") {
      opts.filter = argv[++i] ?? "";
    } else if (arg.startsWith("--filter=")) {
      opts.filter = arg.slice("--filter=".length);
    } else if (arg === "--limit") {
      const val = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isFinite(val) || val <= 0) {
        throw new Error("--limit requires a positive integer");
      }
      opts.limit = val;
    } else if (arg.startsWith("--limit=")) {
      const val = Number.parseInt(arg.slice("--limit=".length), 10);
      if (!Number.isFinite(val) || val <= 0) {
        throw new Error("--limit requires a positive integer");
      }
      opts.limit = val;
    } else {
      throw new Error(`unknown trace dump option: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];

  if (command === "collect") {
    const { args } = parseArgs(argv.slice(1));
    await collectTrace({
      endpoint: args.endpoint ?? process.env.BROWSER_RUNTIME_CDP_ENDPOINT,
      pattern: args.pattern ?? process.env.BROWSER_RUNTIME_PAGE_URL_PATTERN,
      out: args.out,
      options: traceOptionsFromEnv(),
    });
    return;
  }

  if (command === "dump") {
    const opts = parseDumpArgs(argv.slice(1));
    if (!opts.file || !existsSync(opts.file)) {
      return;
    }
    const records = parseTraceLines(readFileSync(opts.file, "utf8"));
    const filtered = filterTraceRecords(records, opts);
    for (const record of filtered) {
      process.stdout.write(`${JSON.stringify(record)}\n`);
    }
    return;
  }

  if (command === "summary") {
    const { args } = parseArgs(argv.slice(1));
    const file = args.file ?? "";
    const records =
      file && existsSync(file) ? parseTraceLines(readFileSync(file, "utf8")) : [];
    process.stdout.write(`${summarizeTraceRecords(records)}\n`);
    return;
  }

  throw new Error(
    "usage: cdp-trace.mjs collect|dump|summary [options]"
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
