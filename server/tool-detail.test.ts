import assert from "node:assert/strict";
import { test } from "node:test";
import { dshToolCallDetail } from "./tool-detail.ts";

test("maps bash and pwsh calls into shell details including workdir and trailing exit codes", () => {
  assert.deepEqual(
    dshToolCallDetail("pwsh", { command: "Get-Location", workdir: "C:\\Git\\Sydney" }, "C:\\Git\\Sydney"),
    { type: "shell", command: "Get-Location", cwd: "C:\\Git\\Sydney", output: "C:\\Git\\Sydney" },
  );
  assert.deepEqual(
    dshToolCallDetail("bash", { command: "false" }, "boom\n[exit code: 1]"),
    { type: "shell", command: "false", output: "boom\n[exit code: 1]", exitCode: 1 },
  );
  assert.deepEqual(
    dshToolCallDetail("bash", { command: "echo ok" }, null),
    { type: "shell", command: "echo ok" },
  );
  assert.equal(dshToolCallDetail("pwsh", {}, "ok"), undefined);
});

test("maps read, write, edit and str_replace_editor into structured file details", () => {
  assert.deepEqual(
    dshToolCallDetail("read", { file_path: "/repo/a.ts", offset: 10, limit: 20 }, "line 10"),
    { type: "read", filePath: "/repo/a.ts", content: "line 10", offset: 10, limit: 20 },
  );
  assert.deepEqual(
    dshToolCallDetail("read_image", { file_path: "/repo/shot.png" }, "[image]"),
    { type: "read", filePath: "/repo/shot.png", content: "[image]" },
  );
  assert.deepEqual(
    dshToolCallDetail("write", { file_path: "/repo/new.ts", content: "" }, "ok"),
    { type: "write", filePath: "/repo/new.ts", content: "" },
  );
  assert.deepEqual(
    dshToolCallDetail("edit", { file_path: "/repo/a.ts", old_string: "foo", new_string: "" }, "ok"),
    { type: "edit", filePath: "/repo/a.ts", oldString: "foo", newString: "" },
  );
  assert.deepEqual(
    dshToolCallDetail("str_replace_editor", { command: "view", path: "/repo/a.ts", view_range: [5, 10] }, "body"),
    { type: "read", filePath: "/repo/a.ts", content: "body", offset: 5, limit: 6 },
  );
  assert.deepEqual(
    dshToolCallDetail("str_replace_editor", { command: "create", path: "/repo/b.ts", file_text: "hi" }, "ok"),
    { type: "write", filePath: "/repo/b.ts", content: "hi" },
  );
  assert.deepEqual(
    dshToolCallDetail("str_replace_editor", { command: "str_replace", path: "/repo/b.ts", old_str: "hi", new_str: "bye" }, "ok"),
    { type: "edit", filePath: "/repo/b.ts", oldString: "hi", newString: "bye" },
  );
});

test("maps search and web fetch tools and leaves unknown or malformed calls unmapped", () => {
  assert.deepEqual(
    dshToolCallDetail("grep", { pattern: "TODO" }, "a.ts:1:TODO"),
    { type: "search", query: "TODO", toolName: "grep", content: "a.ts:1:TODO" },
  );
  assert.deepEqual(
    dshToolCallDetail("glob", { pattern: "**/*.ts" }, "a.ts"),
    { type: "search", query: "**/*.ts", toolName: "glob", content: "a.ts" },
  );
  assert.deepEqual(
    dshToolCallDetail("web_search", { queries: ["paseo", "acp"] }, "results"),
    { type: "search", query: "paseo, acp", toolName: "web_search", content: "results" },
  );
  assert.deepEqual(
    dshToolCallDetail("web_fetch", { url: "https://example.com" }, "body"),
    { type: "fetch", url: "https://example.com", result: "body" },
  );
  assert.equal(dshToolCallDetail("mcp__paseo__list_agents", { limit: 10 }, "ok"), undefined);
  assert.equal(dshToolCallDetail("bash", "not json", null), undefined);
});
