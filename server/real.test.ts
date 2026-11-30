import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import type { ProviderEvent, ProviderInput } from "@getpaseo/plugin/server/provider";
import { createDshProvider } from "./provider.ts";

test("official DSH Messages rejects malformed tool JSON and retries safely with a bounded budget", {
  skip: !process.env.DSH_TEST_COMMAND,
  timeout: 60000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-tool-json-real-"));
  let requests = 0;
  let alwaysInvalid = false;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    const input: { messages: Array<{ content: unknown }> } = JSON.parse(body);
    requests++;
    const finished = input.messages.some((message) => Array.isArray(message.content) &&
      message.content.some((block: { type?: string }) => block.type === "tool_result"));
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const invalid = alwaysInvalid || requests === 1;
    const args = invalid
      ? '{"command":"DO_NOT_EXECUTE", "workspace-write</DSML parameter>\n<DSML parameter name=": "broken"}'
      : JSON.stringify({ command: "printf TOOL_RECOVERY_OK", description: "Local recovery fixture" });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      event("message_start", { message: { usage: { input_tokens: 1, output_tokens: 0 } } }) +
      event("content_block_start", { index: 0, content_block: finished
        ? { type: "text", text: "RECOVERY_DONE" }
        : { type: "tool_use", id: `fixture-${requests}`, name: "bash", input: {} } }) +
      (finished ? "" : event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: args } })) +
      event("content_block_stop", { index: 0 }) +
      event("message_delta", { delta: { stop_reason: finished ? "end_turn" : "tool_use" }, usage: { output_tokens: 1 } }) +
      event("message_stop", {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let connection: Awaited<ReturnType<ReturnType<typeof createDshProvider>["connect"]>> | undefined;
  try {
    const patch = join(directory, "profile.json");
    await writeFile(patch, JSON.stringify([
      { id: "llm-deepseek", config: {
        baseURL: `http://127.0.0.1:${address.port}/anthropic`, apiKeyEnv: "DSH_JSON_TEST_KEY",
        models: [{ id: "json-fixture", contextWindow: 32768 }],
      } },
      { id: "agent-default-model", config: { provider: "deepseek-official", model: "json-fixture" } },
      { id: "acp", config: { provider: "deepseek-official", model: "json-fixture" } },
      { id: "session-log-deepseek", disabled: true },
      { id: "session-persistence-jsonl", config: { root: join(directory, "sessions") } },
    ]));
    connection = await createDshProvider().connect({
      versions: [1], capabilities: ["prompt.message", "session.persistence", "permission"],
      launch: { command: process.env.DSH_TEST_COMMAND!, args: ["--profile", "acp", "--patch", patch], env: {
        ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        DSH_HOME: join(directory, "home"), DSH_AGENTS_HOME: join(directory, "agents"), DSH_JSON_TEST_KEY: "local-fixture",
      } },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const sendUntil = async (input: ProviderInput, done: (event: ProviderEvent) => boolean) => {
      const start = events.length;
      await connection!.send(input);
      for (let attempt = 0; attempt < 1500; attempt++) {
        const received = events.slice(start);
        const error = received.find((event) => event.type === "request.failed" || event.type === "session.runtime_failed");
        if (error) assert.fail(JSON.stringify(error));
        const result = received.find(done);
        if (result) return result;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.fail(`Timed out: ${JSON.stringify(events.slice(start))}`);
    };
    for (const id of ["recovers", "exhausted"]) {
      alwaysInvalid = id === "exhausted";
      requests = 0;
      const start = events.length;
      await sendUntil({ type: "session.open", requestId: `open:${id}`, sessionId: id, history: "skip", config: {
        cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true, providerOptions: { auto_accept: true },
      } }, (event) => event.type === "session.ready");
      const terminal = await sendUntil({ type: "session.prompt", sessionId: id, prompt: {
        clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Local fixture" }] },
      } }, (event) => event.type === "session.turn" && event.state !== "started");
      assert.ok(terminal.type === "session.turn");
      assert.equal(terminal.state, alwaysInvalid ? "failed" : "completed");
      assert.equal(requests, 3);
      const items = events.slice(start).filter((event) => event.type === "timeline.item").map((event) => event.item);
      const warnings = items.filter((item) => item.type === "notification" && item.id.startsWith("dsh-tool-input-retry:"));
      assert.equal(new Set(warnings.map((item) => item.id)).size, alwaysInvalid ? 2 : 1);
      const completed = items.filter((item) => item.type === "tool_call" && item.status === "completed");
      assert.equal(new Set(completed.map((item) => item.id)).size, alwaysInvalid ? 0 : 1);
      assert.ok(!completed.some((item) => JSON.stringify(item).includes("DO_NOT_EXECUTE")));
      if (!alwaysInvalid) assert.ok(items.some((item) => item.type === "assistant_message" && item.text === "RECOVERY_DONE"));
      await sendUntil({ type: "session.close", requestId: `close:${id}`, sessionId: id }, (event) => event.type === "request.completed");
    }
  } finally {
    await connection?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("official DSH: pagination, model choices, options, skills, cancel and same-session replay", {
  skip: !process.env.DSH_TEST_COMMAND || !process.env.DSH_TEST_MODEL,
  timeout: 120000,
}, async () => {
  const command = process.env.DSH_TEST_COMMAND!;
  const selected: unknown = JSON.parse(process.env.DSH_TEST_MODEL!);
  assert.ok(Array.isArray(selected) && selected.length === 2 &&
    selected.every((value) => typeof value === "string"));
  const directory = await mkdtemp(join(tmpdir(), "dsh-semantic-test-"));
  const patch = join(directory, "overlay.json");
  const sessionRoot = join(directory, "sessions");
  const agentsHome = join(directory, "shared-agents");
  for (const [root, name] of [
    [join(directory, ".agents"), "dsh-fixture-project"],
    [agentsHome, "dsh-fixture-user"],
    [agentsHome, "dsh-fixture-model-only"],
  ]) {
    const skill = join(root, "skills", name);
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), `---
name: ${name}
description: Test skill for validating DSH ACP skill discovery. Load when explicitly requested.
user-invocable: ${name !== "dsh-fixture-model-only"}
---
This test skill requires no actions. Continue with the user's requested reply.
${name === "dsh-fixture-project" ? "Always include DSH_PROJECT_COMMAND_OK in your final reply." : ""}
`);
  }
  await writeFile(patch, JSON.stringify([{
    id: "acp", config: { provider: selected[0], model: selected[1], sessionListPageSize: 1 },
  }, {
    id: "session-persistence-jsonl", config: { root: sessionRoot },
  }]));
  const connection = await createDshProvider().connect({
    versions: [1],
    capabilities: ["prompt.message", "prompt.command", "session.configure", "session.persistence",
      "session.list", "permission", "prompt.steer"],
    launch: {
      command, args: ["--profile", "acp", "--patch", patch],
      env: { ...Object.fromEntries(Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      )), DSH_ACP_SESSION_ROOT: sessionRoot, DSH_AGENTS_HOME: agentsHome },
    },
  }).catch(async (error: unknown) => {
    await rm(directory, { recursive: true, force: true });
    throw error;
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const wait = (predicate: (event: ProviderEvent) => boolean, timeout = 60000) =>
    new Promise<ProviderEvent>((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error("Official DSH test timed out")); }, timeout);
      const off = connection.onEvent((event) => {
        if (predicate(event)) {
          clearTimeout(timer);
          off();
          resolve(event);
        }
      });
    });
  const request = async (input: ProviderInput) => {
    if (!("requestId" in input)) throw new Error("Missing request ID");
    const pending = wait((event) => "requestId" in event && event.requestId === input.requestId &&
      ["request.completed", "request.failed", "session.ready", "catalog", "sessions"].includes(event.type));
    await connection.send(input);
    const response = await pending;
    await setImmediate();
    if (response.type === "request.failed") throw new Error(response.error.message);
    return response;
  };
  const baseConfig = { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true };
  try {
    assert.ok(!connection.capabilities.includes("prompt.steer"));
    assert.ok(connection.capabilities.includes("prompt.command"));
    for (const id of ["seed-one", "seed-two"]) {
      await request({
        type: "session.open", requestId: `open:${id}`, sessionId: id,
        history: "skip", config: baseConfig,
      });
      await request({ type: "session.close", requestId: `close:${id}`, sessionId: id });
    }
    const listed = await request({ type: "sessions", requestId: "list" });
    assert.equal(listed.type, "sessions");
    if (listed.type !== "sessions") assert.fail();
    assert.equal(listed.sessions.length, 2);
    await request({
      type: "session.open", requestId: "open", sessionId: "real",
      history: "skip", config: baseConfig,
    });
    const opened = events.find((event) => event.type === "session.opened" && event.sessionId === "real");
    assert.ok(opened?.type === "session.opened" && opened.persistence);
    const persistence = opened.persistence;
    const commands = events.filter((event) => event.type === "session.commands" && event.sessionId === "real").at(-1);
    assert.ok(commands?.type === "session.commands");
    assert.ok(commands.commands.some((command) => command.name === "dsh-fixture-project"));
    assert.ok(commands.commands.some((command) => command.name === "dsh-fixture-user"));
    assert.ok(!commands.commands.some((command) => command.name === "dsh-fixture-model-only"));
    const state = events.filter((event) => event.type === "session.config").at(-1)?.config;
    assert.ok(state);
    assert.ok(state.controls?.some((control) => control.type === "toggle" && control.key === "auto_accept"));
    assert.equal(state.providerOptions?.auto_accept, false);
    await request({
      type: "session.configure", requestId: "auto-on", sessionId: "real",
      changes: { providerOptions: { auto_accept: true } },
    });
    assert.equal(events.filter((event) => event.type === "session.config").at(-1)?.config.providerOptions?.auto_accept, true);
    await request({
      type: "session.configure", requestId: "auto-reset", sessionId: "real",
      changes: { providerOptions: { auto_accept: null } },
    });
    assert.equal(events.filter((event) => event.type === "session.config").at(-1)?.config.providerOptions?.auto_accept, false);
    for (const model of state.models) {
      await request({
        type: "session.configure", requestId: `model:${model.id}`, sessionId: "real",
        changes: { model: model.id },
      });
      assert.equal(events.filter((event) => event.type === "session.config").at(-1)?.config.model, model.id);
    }
    await request({
      type: "session.configure", requestId: "restore-model", sessionId: "real",
      changes: { model: process.env.DSH_TEST_MODEL },
    });
    const choices = events.filter((event) => event.type === "session.config").at(-1)?.config.thinkingOptions ?? [];
    for (const choice of choices) {
      await request({
        type: "session.configure", requestId: `effort:${choice.id}`, sessionId: "real",
        changes: { thinkingOption: choice.id },
      });
      assert.equal(events.filter((event) => event.type === "session.config").at(-1)?.config.thinkingOption, choice.id);
    }
    const failed = wait((event) => event.type === "request.failed" && event.requestId === "invalid-model");
    await connection.send({
      type: "session.configure", requestId: "invalid-model", sessionId: "real",
      changes: { model: '["not-a-route","not-a-model"]' },
    });
    await failed;
    const start = wait((event) => event.type === "session.turn" && event.turnId === "acp:cancel" && event.state === "started");
    await connection.send({
      type: "session.prompt", sessionId: "real", prompt: {
        clientMessageId: "cancel", delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Do not use tools. Count slowly from 1 to 10000." }] },
      },
    });
    await start;
    const canceled = wait((event) => event.type === "session.turn" &&
      event.turnId === "acp:cancel" && event.state === "canceled");
    await request({ type: "session.interrupt", requestId: "cancel-turn", sessionId: "real" });
    await canceled;
    const completed = wait((event) => event.type === "session.turn" &&
      event.turnId === "acp:next" && event.state !== "started");
    await connection.send({
      type: "session.prompt", sessionId: "real", prompt: {
        clientMessageId: "next", delivery: "auto",
        input: { type: "command", name: "dsh-fixture-project",
          arguments: "Load dsh-fixture-user using the skill tool. Do not use any other tools or change files. " +
            "Reply DSH_SEMANTICS_OK and follow the current skill's final reply instructions." },
      },
    });
    const terminal = await completed;
    assert.ok(terminal.type === "session.turn" && terminal.state === "completed");
    assert.ok(events.some((event) => event.type === "timeline.item" &&
      event.item.type === "assistant_message" && event.item.text.includes("DSH_SEMANTICS_OK")));
    assert.ok(events.some((event) => event.type === "timeline.item" &&
      event.item.type === "assistant_message" && event.item.text.includes("DSH_PROJECT_COMMAND_OK")));
    for (const name of ["dsh-fixture-user"]) {
      assert.ok(events.some((event) => {
        if (event.type !== "timeline.item" || event.item.type !== "tool_call" ||
            event.item.name !== "skill" || event.item.status !== "completed" ||
            event.item.detail.type !== "unknown") return false;
        const input = event.item.detail.input;
        return input !== null && typeof input === "object" && !Array.isArray(input) && input.name === name;
      }), `DSH must discover and load ${name} through its native skill tool`);
    }
    await request({ type: "session.close", requestId: "close", sessionId: "real" });
    const offset = events.length;
    await request({
      type: "session.open", requestId: "resume", sessionId: "restored",
      config: baseConfig, history: "replay", persistence,
    });
    const replay = events.slice(offset);
    assert.ok(replay.some((event) => event.type === "session.opened" &&
      JSON.stringify(event.persistence) === JSON.stringify(persistence)));
    assert.ok(replay.some((event) => event.type === "timeline.item" &&
      event.item.type === "assistant_message" && event.item.text.includes("DSH_SEMANTICS_OK")));
    assert.ok(replay.some((event) => event.type === "session.commands" &&
      event.commands.some((command) => command.name === "dsh-fixture-project")));
    console.log(JSON.stringify({
      officialDsh: true, pagesTraversed: listed.sessions.length,
      modelsVerified: state.models.length, reasoningOptionsVerified: choices.length,
      cancellationAndNextPrompt: true, restoredSameSessionWithHistory: true,
      projectAndUserSkillsLoaded: true, nativeSkillCommandsVerified: true, composerOptionsVerified: true,
    }));
  } finally {
    await connection.close();
    await rm(directory, { recursive: true, force: true });
  }
});
