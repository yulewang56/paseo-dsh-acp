import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { discoverProjectMcpServers, expandMcpString, normalizeMcpServerName } from "./mcp-config.mjs";

test("normalizes valid and non-alphanumeric MCP server names consistently with DSH", () => {
  assert.equal(normalizeMcpServerName("ado_office"), "ado_office");
  assert.equal(normalizeMcpServerName("nexus-tool"), "nexus-tool");
  const normalized = normalizeMcpServerName("My Custom Server.v1");
  assert.match(normalized, /^[A-Za-z0-9_-]{1,32}$/);
  assert.ok(normalized.startsWith("My_Custom_Server_v1_"));
  assert.throws(() => normalizeMcpServerName("   "));
  assert.throws(() => normalizeMcpServerName("bad\nname"));
});

test("expands workspaceFolder, env vars and defaults while reporting unset vars", () => {
  assert.deepEqual(
    expandMcpString("${workspaceFolder}/scripts/${TOOL:-run.js}", { cwd: "/repo", env: {} }),
    { value: "/repo/scripts/run.js", missing: [] },
  );
  assert.deepEqual(
    expandMcpString("Bearer ${TOKEN}", { cwd: "/repo", env: { TOKEN: "abc" } }),
    { value: "Bearer abc", missing: [] },
  );
  assert.deepEqual(
    expandMcpString("Bearer ${MISSING_TOKEN}", { cwd: "/repo", env: {} }),
    { value: "Bearer ", missing: ["MISSING_TOKEN"] },
  );
});

test("returns empty discovery when .mcp.json does not exist", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-mcp-empty-"));
  try {
    assert.deepEqual(await discoverProjectMcpServers({ cwd: dir, env: {} }), {
      servers: [],
      warnings: [],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parses stdio, relative commands, HTTP, disabled, SSE, env interpolation and warnings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-mcp-test-"));
  try {
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({
      mcpServers: {
        agency_ado: {
          type: "stdio",
          command: "agency",
          args: ["mcp", "ado", "--cwd", "${workspaceFolder}"],
          env: { MODE: "${MCP_MODE:-readonly}" },
        },
        local_script: {
          type: "stdio",
          command: "./tools/start.cmd",
          args: ["--flag"],
          cwd: "./tools",
        },
        remote_http: {
          type: "http",
          url: "https://example.com/mcp",
          headers: { Authorization: "Bearer ${API_TOKEN}" },
        },
        skipped_disabled: {
          type: "stdio",
          command: "node",
          disabled: true,
        },
        unsupported_sse: {
          type: "sse",
          url: "https://example.com/sse",
        },
        missing_env: {
          type: "http",
          url: "https://example.com/mcp",
          headers: { Authorization: "Bearer ${UNSET_SECRET}" },
        },
        "dup name!": {
          type: "stdio",
          command: "node",
        },
      },
    }), "utf8");

    const result = await discoverProjectMcpServers({
      cwd: dir,
      env: { API_TOKEN: "tok-123" },
    });

    assert.equal(result.servers.length, 4);
    assert.deepEqual(result.servers[0], {
      name: "agency_ado",
      serverName: "agency_ado",
      transport: "stdio",
      command: "agency",
      args: ["mcp", "ado", "--cwd", dir],
      env: { MODE: "readonly" },
      cwd: dir,
    });
    assert.deepEqual(result.servers[1], {
      name: "local_script",
      serverName: "local_script",
      transport: "stdio",
      command: resolve(dir, "./tools/start.cmd"),
      args: ["--flag"],
      env: {},
      cwd: resolve(dir, "./tools"),
    });
    assert.deepEqual(result.servers[2], {
      name: "remote_http",
      serverName: "remote_http",
      transport: "streamable-http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer tok-123" },
    });
    assert.equal(result.servers[3].transport, "stdio");
    assert.match(result.servers[3].serverName, /^dup_name_[0-9a-f]{8}$/);

    assert.equal(result.warnings.length, 2);
    assert.match(result.warnings[0], /unsupported_sse.*SSE/);
    assert.match(result.warnings[1], /missing_env.*UNSET_SECRET/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("supports VS Code servers key and surfaces invalid JSON as warning without throwing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-mcp-vscode-"));
  try {
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({
      servers: {
        docs: { url: "https://docs.example.com/mcp" },
      },
    }), "utf8");
    const ok = await discoverProjectMcpServers({ cwd: dir, env: {} });
    assert.equal(ok.warnings.length, 0);
    assert.deepEqual(ok.servers, [{
      name: "docs",
      serverName: "docs",
      transport: "streamable-http",
      url: "https://docs.example.com/mcp",
      headers: {},
    }]);

    await writeFile(join(dir, ".mcp.json"), "{ invalid json", "utf8");
    const bad = await discoverProjectMcpServers({ cwd: dir, env: {} });
    assert.deepEqual(bad.servers, []);
    assert.equal(bad.warnings.length, 1);
    assert.match(bad.warnings[0], /Invalid JSON/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
