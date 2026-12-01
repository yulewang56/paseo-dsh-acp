import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

const VALID_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;
const VAR_PATTERN = /\$\{([^}]+)\}/g;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Match DSH ACP's server-name normalization so collisions with ACP MCPs are detected. */
export function normalizeMcpServerName(name) {
  if (typeof name !== "string" || name.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error("invalid MCP server name");
  }
  if (VALID_SERVER_NAME.test(name)) return name;
  const base = name
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 20) || "server";
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${base}_${digest}`.slice(0, 32);
}

/**
 * Expand standard `.mcp.json` placeholders:
 * - `${workspaceFolder}` / `${workspaceRoot}` -> cwd
 * - `${VAR:-default}` -> env[VAR] when non-empty, else default
 * - `${VAR}` -> env[VAR] (records missing variable name if undefined)
 */
export function expandMcpString(value, { cwd, env = process.env }) {
  const missing = [];
  const expanded = value.replace(VAR_PATTERN, (_match, expr) => {
    if (expr === "workspaceFolder" || expr === "workspaceRoot") return cwd;
    const sep = expr.indexOf(":-");
    if (sep >= 0) {
      const key = expr.slice(0, sep);
      const fallback = expr.slice(sep + 2);
      const resolved = env[key];
      return resolved !== undefined && resolved !== "" ? resolved : fallback;
    }
    const resolved = env[expr];
    if (resolved === undefined) {
      missing.push(expr);
      return "";
    }
    return resolved;
  });
  return { value: expanded, missing };
}

function expandStringMap(record, context, fieldLabel) {
  const result = {};
  const missing = [];
  for (const [key, raw] of Object.entries(record)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (typeof raw !== "string") {
      return { error: `${fieldLabel}.${key} must be a string` };
    }
    const expanded = expandMcpString(raw, context);
    missing.push(...expanded.missing);
    result[key] = expanded.value;
  }
  if (missing.length > 0) {
    return { error: `${fieldLabel} references unset env var(s): ${[...new Set(missing)].join(", ")}` };
  }
  return { value: result };
}

function resolveCommand(command, cwd) {
  if (isAbsolute(command)) return command;
  if (command.startsWith("./") || command.startsWith("../") ||
      command.startsWith(".\\") || command.startsWith("..\\") ||
      command.includes("/") || command.includes("\\")) {
    return resolve(cwd, command);
  }
  return command;
}

function parseServerEntry(rawName, rawEntry, context) {
  let serverName;
  try {
    serverName = normalizeMcpServerName(rawName);
  } catch (error) {
    return { warning: `${JSON.stringify(rawName)}: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!isRecord(rawEntry)) {
    return { warning: `${rawName}: server entry must be a JSON object` };
  }
  if (rawEntry.disabled === true) {
    return { skipped: true };
  }

  const rawType = typeof rawEntry.type === "string" ? rawEntry.type.trim().toLowerCase() : undefined;
  if (rawType === "sse") {
    return { warning: `${rawName}: SSE transport is not supported by DSH` };
  }

  const isHttp = rawType === "http" || rawType === "streamable-http" || rawType === "streamablehttp" ||
    (rawType === undefined && typeof rawEntry.url === "string" && rawEntry.command === undefined);
  const isStdio = rawType === "stdio" ||
    (rawType === undefined && typeof rawEntry.command === "string");

  if (isHttp) {
    if (typeof rawEntry.url !== "string" || rawEntry.url.trim().length === 0) {
      return { warning: `${rawName}: HTTP MCP server requires a non-empty url` };
    }
    const urlExpanded = expandMcpString(rawEntry.url, context);
    if (urlExpanded.missing.length > 0) {
      return { warning: `${rawName}: url references unset env var(s): ${[...new Set(urlExpanded.missing)].join(", ")}` };
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(urlExpanded.value);
    } catch {
      return { warning: `${rawName}: invalid url "${urlExpanded.value}"` };
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return { warning: `${rawName}: unsupported url protocol "${parsedUrl.protocol}"` };
    }
    let headers = {};
    if (rawEntry.headers !== undefined) {
      if (!isRecord(rawEntry.headers)) {
        return { warning: `${rawName}: headers must be an object` };
      }
      const expandedHeaders = expandStringMap(rawEntry.headers, context, "headers");
      if (expandedHeaders.error) return { warning: `${rawName}: ${expandedHeaders.error}` };
      headers = expandedHeaders.value;
    }
    return {
      server: {
        name: rawName,
        serverName,
        transport: "streamable-http",
        url: urlExpanded.value,
        headers,
      },
    };
  }

  if (isStdio) {
    if (typeof rawEntry.command !== "string" || rawEntry.command.trim().length === 0) {
      return { warning: `${rawName}: stdio MCP server requires a non-empty command` };
    }
    const cmdExpanded = expandMcpString(rawEntry.command, context);
    if (cmdExpanded.missing.length > 0) {
      return { warning: `${rawName}: command references unset env var(s): ${[...new Set(cmdExpanded.missing)].join(", ")}` };
    }
    const args = [];
    if (rawEntry.args !== undefined) {
      if (!Array.isArray(rawEntry.args)) {
        return { warning: `${rawName}: args must be an array of strings` };
      }
      const missingArgs = [];
      for (const entry of rawEntry.args) {
        if (typeof entry !== "string") {
          return { warning: `${rawName}: args must contain only strings` };
        }
        const expanded = expandMcpString(entry, context);
        missingArgs.push(...expanded.missing);
        args.push(expanded.value);
      }
      if (missingArgs.length > 0) {
        return { warning: `${rawName}: args reference unset env var(s): ${[...new Set(missingArgs)].join(", ")}` };
      }
    }
    let env = {};
    if (rawEntry.env !== undefined) {
      if (!isRecord(rawEntry.env)) {
        return { warning: `${rawName}: env must be an object` };
      }
      const expandedEnv = expandStringMap(rawEntry.env, context, "env");
      if (expandedEnv.error) return { warning: `${rawName}: ${expandedEnv.error}` };
      env = expandedEnv.value;
    }
    let cwd = context.cwd;
    if (rawEntry.cwd !== undefined) {
      if (typeof rawEntry.cwd !== "string" || rawEntry.cwd.trim().length === 0) {
        return { warning: `${rawName}: cwd must be a non-empty string` };
      }
      const cwdExpanded = expandMcpString(rawEntry.cwd, context);
      if (cwdExpanded.missing.length > 0) {
        return { warning: `${rawName}: cwd references unset env var(s): ${[...new Set(cwdExpanded.missing)].join(", ")}` };
      }
      cwd = isAbsolute(cwdExpanded.value) ? cwdExpanded.value : resolve(context.cwd, cwdExpanded.value);
    }
    return {
      server: {
        name: rawName,
        serverName,
        transport: "stdio",
        command: resolveCommand(cmdExpanded.value, context.cwd),
        args,
        env,
        cwd,
      },
    };
  }

  return {
    warning: `${rawName}: unsupported MCP server configuration${rawType ? ` (type "${rawType}")` : ""}`,
  };
}

/**
 * Discover and parse `<cwd>/.mcp.json` into DSH `McpClient` configs.
 * Missing files return an empty list; invalid JSON or bad entries produce
 * warnings rather than aborting session open.
 */
export async function discoverProjectMcpServers({ cwd, env = process.env }) {
  if (typeof cwd !== "string" || cwd.trim().length === 0) {
    return { servers: [], warnings: [] };
  }
  const filePath = join(cwd, ".mcp.json");
  let rawText;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { servers: [], warnings: [] };
    }
    return {
      servers: [],
      warnings: [`Cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ""));
  } catch (error) {
    return {
      servers: [],
      warnings: [`Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  if (!isRecord(parsed)) {
    return { servers: [], warnings: [`${filePath} must contain a JSON object`] };
  }
  const table = isRecord(parsed.mcpServers)
    ? parsed.mcpServers
    : isRecord(parsed.servers)
      ? parsed.servers
      : undefined;
  if (!table) {
    return { servers: [], warnings: [`${filePath} is missing an "mcpServers" object`] };
  }

  const servers = [];
  const warnings = [];
  const seen = new Set();
  const context = { cwd, env };

  for (const [rawName, rawEntry] of Object.entries(table)) {
    const result = parseServerEntry(rawName, rawEntry, context);
    if (result.skipped) continue;
    if (result.warning) {
      warnings.push(result.warning);
      continue;
    }
    if (seen.has(result.server.serverName)) {
      warnings.push(`${rawName}: duplicate normalized server name "${result.server.serverName}"`);
      continue;
    }
    seen.add(result.server.serverName);
    servers.push(result.server);
  }

  return { servers, warnings };
}
