import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Readable, Writable } from "node:stream";
import { createHash } from "node:crypto";
import {
  DEFAULT_PRESET_ID,
  agentCatalogText,
  agentConfigOption,
  childAgentOptions,
  discoverAgentDefinitions,
  findAgentDefinition,
  resolveAgentModel,
} from "./agents.mjs";
import { discoverProjectMcpServers, normalizeMcpServerName } from "./mcp-config.mjs";

export const name = "paseo-dsh-overlay";
export const inject = [
  "agents",
  "llm",
  "sessionPersistence",
  "sessions",
  "skills",
  "workingDirectory",
  "loader",
  "tools",
  "subagents",
  "systemPrompt",
];

const HELPER_PATH = fileURLToPath(new URL("./agent-preset.mjs", import.meta.url));

export async function apply(ctx, config = {}) {
  const requireDsh = createRequire(realpathSync(process.argv[1]));
  const acpPath = requireDsh.resolve("@deepseek-ai/dsh-acp");
  const acp = await import(pathToFileURL(acpPath).href);
  const sdk = await import(pathToFileURL(createRequire(acpPath).resolve("@agentclientprotocol/sdk")).href);
  const loader = await import(pathToFileURL(requireDsh.resolve("@deepseek-ai/cordis-plugin-loader")).href);
  const tools = await import(pathToFileURL(requireDsh.resolve("@deepseek-ai/dsh-tools")).href);
  const llm = await import(pathToFileURL(requireDsh.resolve("@deepseek-ai/dsh-llm")).href);
  const mcpClient = await import(pathToFileURL(requireDsh.resolve("@deepseek-ai/dsh-mcp-client")).href);
  const yaml = await import(pathToFileURL(requireDsh.resolve("yaml")).href);
  const helper = await import(pathToFileURL(HELPER_PATH).href);
  const entry = [...ctx.loader.entries()].find((item) => item.options.id === "acp");
  if (!entry || entry.options.name !== "@deepseek-ai/dsh-acp") {
    throw new Error("Cannot locate the official DSH ACP configuration");
  }
  const options = acp.Config(loader.interpolate(entry.ctx, entry.options.config ?? {}));
  const stream = config.stream ?? sdk.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
  return withExtensions(ctx, options, acp, stream, {
    defineTool: tools.defineTool,
    createUserMessage: llm.createUserMessage,
    helperPath: HELPER_PATH,
    discoverAgentDefinitions,
    agentConfigOption,
    agentCatalogText,
    findAgentDefinition,
    resolveAgentModel,
    childAgentOptions,
    yaml,
    DEFAULT_PRESET_ID,
    projectMcp: config.projectMcp !== false,
    discoverProjectMcpServers,
    normalizeMcpServerName,
    async mountMcpServer(agent, server) {
      const mcpConfig = mcpClient.Config(
        server.transport === "stdio"
          ? {
              transport: "stdio",
              serverName: server.serverName,
              command: server.command,
              args: server.args,
              env: server.env,
              cwd: server.cwd,
              failOnStartupError: true,
            }
          : {
              transport: "streamable-http",
              serverName: server.serverName,
              url: server.url,
              headers: server.headers,
              failOnStartupError: true,
            },
      );
      const fiber = agent.ctx.plugin(mcpClient, mcpConfig);
      try {
        await fiber;
      } catch (error) {
        await Promise.resolve(fiber.dispose()).catch(() => {});
        throw error;
      }
      return async () => { await fiber.dispose(); };
    },
    async mountAgent(agent, definition) {
      if (!definition) return async () => {};
      const fiber = agent.ctx.plugin(helper, {
        prompt: definition.prompt,
        tools: definition.tools ?? null,
      });
      await fiber;
      return async () => { await fiber.dispose(); };
    },
  });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function catalogDigest(definitions) {
  return createHash("sha256")
    .update(definitions.map((definition) => `${definition.presetId}:${definition.contentHash}`).join("|"))
    .digest("hex")
    .slice(0, 16);
}

function mergeAgentOption(configOptions, agentOption) {
  const base = Array.isArray(configOptions) ? configOptions.filter((option) => option?.id !== "agent") : [];
  return [...base, agentOption];
}

function requestedAgentFrom(params) {
  const value = params?._meta?._paseo?.providerOptions?.agent;
  return typeof value === "string" && value !== "" ? value : undefined;
}

function modelOptionOf(configOptions) {
  return Array.isArray(configOptions)
    ? configOptions.find((option) => option?.id === "model" || option?.category === "model")
    : undefined;
}

function reasoningOptionOf(configOptions) {
  return Array.isArray(configOptions)
    ? configOptions.find((option) => option?.id === "reasoning_effort" || option?.category === "thought_level")
    : undefined;
}

function modelSelectionFromOptions(configOptions) {
  const option = modelOptionOf(configOptions);
  if (typeof option?.currentValue !== "string") return undefined;
  try {
    const parsed = JSON.parse(option.currentValue);
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") return undefined;
    const reasoning = reasoningOptionOf(configOptions);
    const effort = typeof reasoning?.currentValue === "string" && reasoning.currentValue !== "" ? reasoning.currentValue : undefined;
    return { provider: parsed[0], model: parsed[1], ...(effort ? { reasoningEffort: effort } : {}) };
  } catch {
    return undefined;
  }
}

function modelSelectionValue(provider, model) {
  return JSON.stringify([provider, model]);
}

function ensureSelectLeaf(option, value, name, groupName) {
  const entries = Array.isArray(option.options) ? option.options : [];
  const hasValue = (candidate) => "value" in candidate
    ? candidate.value === value
    : Array.isArray(candidate.options) && candidate.options.some((leaf) => leaf.value === value);
  if (hasValue) return;
  const group = groupName === undefined ? undefined : entries.find((entry) => entry.group === groupName);
  if (group && Array.isArray(group.options)) {
    group.options = [{ value, name }, ...group.options];
    return;
  }
  if (entries.some((entry) => "group" in entry)) {
    entries.push({ group: groupName ?? "custom", name: groupName ?? "Custom", options: [{ value, name }] });
    return;
  }
  entries.push({ value, name });
}

function withModelSelection(configOptions, selection) {
  const options = structuredClone(configOptions);
  const modelOption = modelOptionOf(options);
  if (!modelOption) throw new Error("DSH session does not expose a model config option");
  const value = modelSelectionValue(selection.provider, selection.model);
  ensureSelectLeaf(modelOption, value, selection.model, selection.provider);
  modelOption.currentValue = value;
  const reasoningOption = reasoningOptionOf(options);
  if (selection.reasoningEffort !== undefined) {
    if (!reasoningOption) throw new Error(`model ${selection.provider}/${selection.model} does not expose a reasoning effort option`);
    ensureSelectLeaf(reasoningOption, selection.reasoningEffort, selection.reasoningEffort);
    reasoningOption.currentValue = selection.reasoningEffort;
  } else if (reasoningOption) {
    ensureSelectLeaf(reasoningOption, "", "Provider default");
    reasoningOption.currentValue = "";
  }
  return options;
}

function sameModelSelection(left, right) {
  if (left === undefined || right === undefined) return left === right;
  return left.provider === right.provider && left.model === right.model &&
    left.reasoningEffort === right.reasoningEffort;
}

export function withToolInputRecovery(ctx, notify, lifetime) {
  const attempts = new WeakMap();
  ctx.on("agent/request-error", async (payload, next) => {
    if (payload.failure.code !== "MALFORMED_RESPONSE" ||
        payload.failure.message !== "DeepSeek Messages stream: tool input is invalid JSON") {
      return next();
    }
    const signal = AbortSignal.any([payload.signal, lifetime]);
    signal.throwIfAborted();
    const downstream = await next();
    signal.throwIfAborted();
    if (downstream !== undefined) return downstream;
    const { agent, turn, step } = payload;
    const previous = attempts.get(agent.session);
    const retry = previous?.turn === turn && previous.step === step ? previous.retry + 1 : 1;
    if (retry > 2) return;
    attempts.set(agent.session, { turn, step, retry });
    const message = `DSH received invalid tool JSON; retrying model request (${retry}/2). No tools from the failed response were executed.`;
    ctx.logger.warn(message);
    await notify({
      jsonrpc: "2.0", method: "dsh/tool_input_retry",
      params: { sessionId: agent.session.id, turn, step, retry, message },
    });
    signal.throwIfAborted();
    // DSH settles failed streams as attempts, not messages, before this hook.
    return { kind: "retry" };
  });
}

/**
 * Production wrapper. Exported so a fixture can drive the ACP stream without
 * launching DSH or calling a model.
 */
export function withExtensions(ctx, config, acp, transport, deps) {
  const pending = new Map();
  const sessions = new Map();
  const caches = new Map();
  const catalogDigests = new Map();
  const warningState = new Map();
  const pendingChildMounts = new Map();
  const childMountPromises = new Map();
  const lifetime = new AbortController();
  const writer = transport.writable.getWriter();
  let output = Promise.resolve();
  let closed = false;
  let timer;
  let mcpReplySeq = 0;

  const MCP_COMMAND = {
    name: "mcp",
    description: "List MCP servers and status, or run `/mcp reload` to reload .mcp.json",
    input: { hint: "[reload]" },
  };

  const withBuiltinCommands = (skillCommands) => {
    const filtered = skillCommands.filter((command) => command.name !== MCP_COMMAND.name);
    return [...filtered, MCP_COMMAND];
  };

  const send = (message) => {
    const operation = output.then(() => writer.write(message));
    output = operation.catch(() => {});
    return operation;
  };

  withToolInputRecovery(ctx, send, lifetime.signal);

  const refreshSkills = async (sessionId) => {
    if (closed) return;
    try {
      const agent = ctx.agents.get(sessionId);
      if (!agent) return;
      const cwd = await ctx.workingDirectory.ensure(agent);
      const snapshot = await ctx.skills.snapshot({ cwd, scope: agent, signal: lifetime.signal });
      const commands = withBuiltinCommands(
        snapshot.skills
          .filter((skill) => skill.invocation.userInvocable)
          .map(({ name, description }) => ({ name, description })),
      );
      await send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "available_commands_update", availableCommands: commands },
        },
      });
      const warning = snapshot.complete
        ? undefined
        : "DSH skill discovery is incomplete; only confirmed skills are listed.";
      await publishWarning(sessionId, "skills", warning);
    } catch (error) {
      if (closed) return;
      ctx.logger.warn(`DSH skill refresh failed: ${String(error)}`);
      await send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "available_commands_update", availableCommands: [MCP_COMMAND] },
        },
      });
      await publishWarning(sessionId, "skills", `DSH skill discovery failed: ${String(error)}`);
    }
  };

  const warningMethodFor = (kind) =>
    kind === "skills" ? "dsh/skills_warning" : kind === "mcp" ? "dsh/mcp_warning" : "dsh/agents_warning";

  const warningDismissedMessageFor = (kind) =>
    kind === "skills"
      ? "DSH skill discovery completed."
      : kind === "mcp"
        ? "Project MCP (.mcp.json) servers loaded."
        : "DSH agent discovery completed.";

  const publishWarning = async (sessionId, kind, message) => {
    if (closed) return;
    const current = warningState.get(sessionId) ?? {};
    if (message === undefined) {
      if (current[kind] === undefined) return;
      current[kind] = undefined;
      warningState.set(sessionId, current);
      await send({
        jsonrpc: "2.0",
        method: warningMethodFor(kind),
        params: { sessionId, message: warningDismissedMessageFor(kind), dismissed: true },
      });
      return;
    }
    if (current[kind] === message) return;
    current[kind] = message;
    warningState.set(sessionId, current);
    await send({
      jsonrpc: "2.0",
      method: warningMethodFor(kind),
      params: { sessionId, message },
    });
  };

  const ensureAgents = async (cwd, signal) => {
    const discovery = await deps.discoverAgentDefinitions({ cwd, env: process.env, signal, yaml: deps.yaml });
    const digest = catalogDigest(discovery.agents);
    const cached = caches.get(cwd);
    if (cached?.digest === digest) return cached;
    const entry = {
      digest,
      agents: discovery.agents,
      warnings: [...discovery.warnings],
    };
    caches.set(cwd, entry);
    return entry;
  };

  const definitionFor = (state, value) => {
    if (value === deps.DEFAULT_PRESET_ID) return undefined;
    return state.agents.find((definition) => definition.presetId === value);
  };

  const rootChangeAllowed = (agent) => {
    const boundary = ctx.agents.turnBoundaryOf(agent.session);
    return boundary.openTurnStartSeq === null && boundary.lastTurn === 0;
  };

  const applyRootModel = (agent, state, selection) => {
    if (selection === undefined) return false;
    if (!agent.model || typeof agent.model.select !== "function") {
      throw new Error("DSH agent model control is unavailable");
    }
    const options = withModelSelection(state.configOptions, selection);
    agent.model.select(selection);
    state.configOptions = options;
    return true;
  };

  const installRootMount = async (state, agent, definition) => {
    const previousMount = state.rootMount;
    const previousDefinition = state.rootDefinition;
    if (previousMount) {
      try {
        await previousMount();
      } catch (error) {
        ctx.logger.warn(`DSH root agent composition cleanup failed: ${String(error)}`);
      }
    }
    state.rootMount = undefined;
    state.rootDefinition = undefined;
    if (!definition) return;
    try {
      state.rootMount = await deps.mountAgent(agent, definition);
      state.rootDefinition = definition;
    } catch (error) {
      if (previousDefinition) {
        try {
          state.rootMount = await deps.mountAgent(agent, previousDefinition);
          state.rootDefinition = previousDefinition;
        } catch (restoreError) {
          ctx.logger.warn(`DSH root agent composition restore failed: ${String(restoreError)}`);
        }
      }
      throw error;
    }
  };

  const mcpStartupTimeoutMs = typeof deps.mcpStartupTimeoutMs === "number" && deps.mcpStartupTimeoutMs > 0
    ? deps.mcpStartupTimeoutMs
    : 15_000;

  const disposeMcpMounts = async (state) => {
    const mounts = state.mcpMounts ?? [];
    state.mcpMounts = [];
    if (mounts.length === 0) return;
    await Promise.allSettled(mounts.map((dispose) => Promise.resolve().then(() => dispose())));
  };

  const mountProjectMcp = async (sessionId, cwd, state, agent, acpMcpServers) => {
    if (state.mcpMounted) return;
    if (Array.isArray(acpMcpServers)) state.acpMcpServers = acpMcpServers;
    state.mcpEntries = [];
    state.mcpParseWarnings = [];
    if (deps.projectMcp === false) {
      state.mcpMounted = true;
      await publishWarning(sessionId, "mcp", undefined);
      return;
    }
    if (!deps.discoverProjectMcpServers || !deps.mountMcpServer || !agent) return;
    state.mcpMounted = true;
    const discovered = await deps.discoverProjectMcpServers({ cwd, env: process.env });
    state.mcpParseWarnings = [...discovered.warnings];
    const warnings = [...discovered.warnings];
    const reserved = new Set((state.acpMcpServers ?? []).map((entry) => entry.serverName));
    const candidates = [];
    for (const server of discovered.servers) {
      if (reserved.has(server.serverName)) {
        const reason = `skipped because "${server.serverName}" is already provided by ACP`;
        warnings.push(`${server.name}: ${reason}`);
        state.mcpEntries.push({
          name: server.name,
          serverName: server.serverName,
          transport: server.transport,
          status: "skipped",
          detail: reason,
        });
        continue;
      }
      const entry = {
        name: server.name,
        serverName: server.serverName,
        transport: server.transport,
        status: "connecting",
        detail: undefined,
      };
      state.mcpEntries.push(entry);
      candidates.push({ server, entry });
    }
    if (candidates.length > 0) {
      const mountGeneration = (state.mcpGeneration ?? 0) + 1;
      state.mcpGeneration = mountGeneration;
      await Promise.allSettled(candidates.map(async ({ server, entry }) => {
        const mountPromise = Promise.resolve().then(() => deps.mountMcpServer(agent, server));
        let timerId;
        const timeoutPromise = new Promise((resolve) => {
          timerId = setTimeout(() => resolve({ timedOut: true }), mcpStartupTimeoutMs);
          timerId.unref?.();
        });
        const outcome = await Promise.race([
          mountPromise.then(
            (dispose) => ({ dispose }),
            (error) => ({ error }),
          ),
          timeoutPromise,
        ]);
        if (timerId !== undefined) clearTimeout(timerId);
        const stale = () => closed || state.closed || state.mcpGeneration !== mountGeneration;
        if (outcome.timedOut) {
          const seconds = Math.round(mcpStartupTimeoutMs / 1000);
          entry.status = "connecting";
          entry.detail = `startup timed out after ${seconds}s (continuing in background)`;
          warnings.push(`${server.name}: ${entry.detail}`);
          void mountPromise.then(
            (dispose) => {
              if (stale()) {
                void Promise.resolve(dispose()).catch(() => {});
              } else {
                entry.status = "connected";
                entry.detail = undefined;
                state.mcpMounts.push(dispose);
              }
            },
            (error) => {
              const reason = error instanceof Error ? error.message : String(error);
              if (!stale()) {
                entry.status = "failed";
                entry.detail = reason;
              }
              ctx.logger.warn(`Project MCP "${server.name}" failed after startup timeout: ${reason}`);
            },
          );
          return;
        }
        if (outcome.error !== undefined) {
          const reason = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
          entry.status = "failed";
          entry.detail = reason;
          ctx.logger.warn(`Project MCP "${server.name}" failed to start: ${reason}`);
          warnings.push(`${server.name}: ${reason}`);
          return;
        }
        if (stale()) {
          await Promise.resolve(outcome.dispose()).catch(() => {});
        } else {
          entry.status = "connected";
          entry.detail = undefined;
          state.mcpMounts.push(outcome.dispose);
        }
      }));
    }
    if (warnings.length > 0) {
      const summary = warnings.length > 5
        ? `${warnings.slice(0, 5).join("; ")} (+${warnings.length - 5} more)`
        : warnings.join("; ");
      await publishWarning(sessionId, "mcp", summary);
    } else {
      await publishWarning(sessionId, "mcp", undefined);
    }
  };

  const countMcpTools = (agent, serverName) => {
    const tools = agent?.ctx?.tools ?? ctx.tools;
    if (!tools || typeof tools.definitions !== "function") return undefined;
    try {
      const defs = tools.definitions(agent);
      if (!Array.isArray(defs)) return undefined;
      const prefix = `mcp__${serverName}__`;
      return defs.filter((def) => typeof def?.name === "string" && def.name.startsWith(prefix)).length;
    } catch {
      return undefined;
    }
  };

  const formatMcpStatus = (state, agent, reloaded = false) => {
    const lines = [reloaded ? "### MCP Servers (reloaded `.mcp.json`)" : "### MCP Servers"];
    const acpServers = state.acpMcpServers ?? [];
    const projectEntries = state.mcpEntries ?? [];
    const parseWarnings = state.mcpParseWarnings ?? [];

    const formatRow = (label, serverName, transport, source, status, detail) => {
      const count = status === "connected" ? countMcpTools(agent, serverName) : undefined;
      const toolSuffix = count !== undefined ? `, ${count} tool${count === 1 ? "" : "s"}` : "";
      const alias = label !== serverName ? ` (\`${serverName}\`)` : "";
      const detailSuffix = detail ? ` — ${detail}` : "";
      return `- \`${label}\`${alias} [${source}, ${transport}]: **${status}**${toolSuffix}${detailSuffix}`;
    };

    if (acpServers.length === 0 && projectEntries.length === 0) {
      lines.push(
        deps.projectMcp === false
          ? "- No MCP servers active (`projectMcp` is disabled in DeepSeek Harness plugin settings)."
          : `- No MCP servers configured for \`${state.cwd}\` (no \`.mcp.json\` entries or ACP servers).`,
      );
    } else {
      for (const server of acpServers) {
        lines.push(formatRow(server.name, server.serverName, server.transport, "acp", "connected"));
      }
      for (const entry of projectEntries) {
        lines.push(formatRow(entry.name, entry.serverName, entry.transport, ".mcp.json", entry.status, entry.detail));
      }
    }
    if (parseWarnings.length > 0) {
      lines.push("", "**Warnings:**");
      for (const warning of parseWarnings) lines.push(`- ${warning}`);
    }
    lines.push("", "_Tip: run `/mcp reload` to re-read `.mcp.json` and reconnect project MCP servers._");
    return lines.join("\n");
  };

  const replyEphemeral = async (id, sessionId, text) => {
    await send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: `paseo-mcp-${++mcpReplySeq}`,
          content: { type: "text", text },
        },
      },
    });
    await send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  };

  const handleMcpCommand = async (id, sessionId, rawArg) => {
    const state = sessions.get(sessionId);
    if (!state) {
      await fail(id, `Unknown session: ${sessionId}`);
      return;
    }
    const operation = state.queue.then(async () => {
      const arg = rawArg.trim().toLowerCase();
      const agent = ctx.agents.get(sessionId);
      if (arg === "" || arg === "status" || arg === "list") {
        await replyEphemeral(id, sessionId, formatMcpStatus(state, agent, false));
        return;
      }
      if (arg === "reload") {
        if (deps.projectMcp === false) {
          await replyEphemeral(
            id,
            sessionId,
            "Project `.mcp.json` discovery is disabled in DeepSeek Harness plugin settings (`projectMcp: false`). Enable it and reload the agent to use `.mcp.json`.",
          );
          return;
        }
        state.mcpGeneration = (state.mcpGeneration ?? 0) + 1;
        await disposeMcpMounts(state);
        state.mcpMounted = false;
        await mountProjectMcp(sessionId, state.cwd, state, agent, state.acpMcpServers);
        await replyEphemeral(id, sessionId, formatMcpStatus(state, agent, true));
        return;
      }
      await replyEphemeral(id, sessionId, `Unknown \`/mcp\` subcommand \`${rawArg.trim()}\`.\n\nUsage: \`/mcp\` or \`/mcp reload\`.`);
    });
    state.queue = operation.catch(() => {});
    await operation;
  };

  const attachAgent = async (sessionId, cwd, result, existing, requested, resume, options = {}) => {
    const entry = await ensureAgents(cwd);
    const state = existing ?? {
      cwd,
      configOptions: [],
      agents: [],
      agentValue: DEFAULT_PRESET_ID,
      agentOption: undefined,
      digest: undefined,
      rootMount: undefined,
      rootDefinition: undefined,
      baseSelection: undefined,
      modelOverridden: false,
      pendingInitialAgent: false,
      mcpMounted: false,
      mcpMounts: [],
      mcpEntries: [],
      mcpParseWarnings: [],
      acpMcpServers: [],
      mcpGeneration: 0,
      closed: false,
      queue: Promise.resolve(),
    };
    state.cwd = cwd;
    state.agents = entry.agents;
    state.digest = entry.digest;
    state.configOptions = Array.isArray(result?.configOptions) ? result.configOptions : state.configOptions;
    state.queue ??= Promise.resolve();
    state.mcpMounts ??= [];
    const currentSelection = modelSelectionFromOptions(state.configOptions);
    state.baseSelection = currentSelection;
    const value = typeof requested === "string" && requested !== "" ? requested : DEFAULT_PRESET_ID;
    const definition = definitionFor(state, value);
    if (value !== DEFAULT_PRESET_ID && !definition) {
      throw new Error(`The selected agent definition is no longer available: ${value}`);
    }
    if (definition && !definition.availableForRoot) {
      throw new Error(`${definition.name} cannot be selected for a root agent: ${definition.unavailableForRoot}`);
    }
    const agent = ctx.agents.get(sessionId);
    if (definition && !agent) throw new Error("DSH agent is unavailable for agent composition");
    let modelApplied = false;
    let selection;
    if (!resume && definition?.model !== undefined) {
      selection = await deps.resolveAgentModel(definition, ctx.llm);
      if (!selection) throw new Error(`agent "${definition.id}" has no resolvable model`);
      if (!currentSelection) throw new Error("DSH session has no committed model selection to restore");
      modelApplied = applyRootModel(agent, state, selection);
    }
    try {
      await installRootMount(state, agent, definition);
    } catch (error) {
      if (modelApplied && currentSelection) {
        applyRootModel(agent, state, currentSelection);
      }
      throw error;
    }
    state.agentValue = value;
    state.modelOverridden = Boolean(definition?.model);
    state.pendingInitialAgent = !resume && definition !== undefined;
    state.agentOption = deps.agentConfigOption(entry.agents, value);
    state.configOptions = mergeAgentOption(state.configOptions, state.agentOption);
    sessions.set(sessionId, state);
    if (result && typeof result === "object") result.configOptions = state.configOptions;
    if (entry.warnings.length > 0) {
      await publishWarning(sessionId, "agents", entry.warnings.slice(0, 3).join("; "));
    } else {
      await publishWarning(sessionId, "agents", undefined);
    }
    await mountProjectMcp(sessionId, cwd, state, agent, options.acpMcpServers);
    return state;
  };

  const fail = async (id, message) => {
    await send({
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message },
    });
  };

  const doSetAgent = async (id, params) => {
    const sessionId = params.sessionId;
    const state = sessions.get(sessionId);
    if (!state) {
      await fail(id, `Unknown session: ${sessionId}`);
      return;
    }
    if (typeof params.value !== "string" || params.value.trim() === "") {
      await fail(id, "Agent selection requires a non-empty agent id");
      return;
    }
    const requested = params.value;
    const agent = ctx.agents.get(sessionId);
    if (!agent) {
      await fail(id, `Unknown session: ${sessionId}`);
      return;
    }
    try {
      const entry = await ensureAgents(state.cwd);
      state.agents = entry.agents;
      const definition = definitionFor(state, requested);
      if (requested !== deps.DEFAULT_PRESET_ID && !definition) {
        throw new Error(`Unknown agent definition: ${requested}`);
      }
      if (definition && !definition.availableForRoot) {
        throw new Error(`${definition.name} cannot be selected for a root agent: ${definition.unavailableForRoot}`);
      }
      if (requested !== state.agentValue && !rootChangeAllowed(agent)) {
        throw new Error("Agent can only be selected before this session's first turn; create a new agent to change it");
      }
      const previousSelection = modelSelectionFromOptions(state.configOptions);
      let targetSelection;
      if (requested === deps.DEFAULT_PRESET_ID) targetSelection = state.baseSelection;
      else if (definition.model !== undefined) {
        targetSelection = await deps.resolveAgentModel(definition, ctx.llm);
        if (!targetSelection) throw new Error(`agent "${definition.name}" has no resolvable model`);
      } else if (state.modelOverridden) {
        targetSelection = state.baseSelection;
      }
      if (targetSelection !== undefined && !previousSelection) {
        throw new Error("DSH session has no committed model selection to restore");
      }
      const needsChange = requested !== state.agentValue;
      const initialReapply = !needsChange && state.pendingInitialAgent;
      const modelChanged = targetSelection !== undefined && !sameModelSelection(previousSelection, targetSelection);
      let modelApplied = false;
      try {
        if ((needsChange || initialReapply) && modelChanged) modelApplied = applyRootModel(agent, state, targetSelection);
        if (needsChange) await installRootMount(state, agent, definition);
      } catch (error) {
        if ((needsChange || initialReapply) && modelChanged && modelApplied && previousSelection) {
          applyRootModel(agent, state, previousSelection);
        }
        throw error;
      }
      if (needsChange) {
        state.agentValue = requested;
        state.modelOverridden = definition?.model !== undefined;
        state.pendingInitialAgent = false;
      } else if (initialReapply) {
        state.pendingInitialAgent = false;
      }
      state.agentOption = deps.agentConfigOption(entry.agents, requested);
      state.configOptions = mergeAgentOption(state.configOptions, state.agentOption);
      if (entry.warnings.length > 0) {
        await publishWarning(sessionId, "agents", entry.warnings.slice(0, 3).join("; "));
      }
      await send({ jsonrpc: "2.0", id, result: { configOptions: state.configOptions } });
      await publishConfig(sessionId);
    } catch (error) {
      ctx.logger.warn(`DSH agent selection failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      await fail(id, `Agent selection failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const setAgent = async (id, params) => {
    const state = sessions.get(params?.sessionId);
    if (!state) {
      await fail(id, `Unknown session: ${params?.sessionId}`);
      return;
    }
    const operation = state.queue.then(() => doSetAgent(id, params));
    state.queue = operation.catch(() => {});
    await operation;
  };

  const refreshAgents = async (sessionId) => {
    const state = sessions.get(sessionId);
    if (!state) return;
    const previous = state.agentOption?.currentValue;
    const previousDigest = state.digest;
    const entry = await ensureAgents(state.cwd, lifetime.signal);
    state.agents = entry.agents;
    state.digest = entry.digest;
    state.agentOption = deps.agentConfigOption(entry.agents, state.agentValue);
    state.configOptions = mergeAgentOption(state.configOptions, state.agentOption);
    if (previous !== state.agentOption.currentValue || previousDigest !== entry.digest) {
      await send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "config_option_update", configOptions: state.configOptions },
        },
      });
    }
  };

  const refreshSession = async (sessionId) => {
    await refreshSkills(sessionId);
    await refreshAgents(sessionId);
  };

  const publishConfig = async (sessionId) => {
    const state = sessions.get(sessionId);
    if (!state) return;
    await send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "config_option_update", configOptions: state.configOptions },
      },
    });
  };

  ctx.on("skills/change", () => {
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      for (const id of sessions.keys()) {
        void refreshSkills(id).catch((error) => ctx.logger.warn(`DSH skill update failed: ${String(error)}`));
      }
    }, 50);
  });

  const takePendingChild = (agent, messages) => {
    const parentId = agent.session.header.parentSession;
    if (parentId === undefined) return undefined;
    const queue = pendingChildMounts.get(String(parentId));
    if (!queue || queue.length === 0) return undefined;
    const text = messages
      .flatMap((message) => message.content)
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    let index = queue.findIndex((entry) => text.includes(entry.task));
    if (index < 0) index = 0;
    const [entry] = queue.splice(index, 1);
    if (queue.length === 0) pendingChildMounts.delete(String(parentId));
    return entry;
  };

  ctx.on("agent/pre-step", async ({ agent, messages, signal }, next) => {
    if (!childMountPromises.has(agent.session.id)) {
      const pending = takePendingChild(agent, messages);
      if (pending) {
        pending.claimed = true;
        const mount = deps.mountAgent(agent, pending.definition).then(() => undefined);
        childMountPromises.set(agent.session.id, mount);
        try {
          await mount;
        } catch (error) {
          childMountPromises.delete(agent.session.id);
          ctx.logger.warn(`DSH child agent composition failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
          throw error;
        }
      }
    }
    const decision = await next();
    if (decision.kind === "reject") return decision;
    const cwd = await ctx.workingDirectory.ensure(agent, signal);
    const entry = await ensureAgents(cwd, signal);
    const text = deps.agentCatalogText(entry.agents);
    if (text === "") return decision;
    const digest = catalogDigest(entry.agents);
    if (catalogDigests.get(agent.session.id) === digest) return decision;
    catalogDigests.set(agent.session.id, digest);
    signal.throwIfAborted();
    return {
      ...decision,
      messages: [
        ...decision.messages,
        deps.createUserMessage({
          content: [{ type: "text", text }],
          source: { kind: "user" },
        }),
      ],
    };
  });

  const delegate = deps.defineTool({
    name: "delegate_to_agent",
    description: "Delegate a self-contained task to a configured agent definition in a fresh child session. Use an exact agent id from the available_agents catalog. The child gets its own conversation, persona, and tool restrictions; the result arrives as a completion notice. This does not change the current session's model, reasoning effort, or permissions.",
    parameters: {
      agent: { type: "string", required: true, description: "Exact agent id from available_agents." },
      task: { type: "string", required: true, description: "Self-contained task for the child agent." },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          childId: { type: "string", required: true },
          agent: { type: "string", required: true },
        },
      },
      render: (_args, value) => [{ type: "text", text: `started subagent ${value.childId} using agent ${value.agent}` }],
    },
    async execute(args, exec) {
      const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal);
      const entry = await ensureAgents(cwd, exec.signal);
      const definition = deps.findAgentDefinition(entry.agents, args.agent);
      if (!definition) throw new Error(`Unknown agent definition: ${args.agent}`);
      if (!definition.modelInvocable) throw new Error(`Agent "${definition.id}" is not available for model invocation`);
      if (!definition.availableForChild) {
        throw new Error(`Agent "${definition.id}" is not executable: ${definition.unavailableForChild}`);
      }
      const selection = await deps.resolveAgentModel(definition, ctx.llm);
      const agentOptions = deps.childAgentOptions(definition, selection);
      const parentId = String(exec.agent.id);
      const pending = { definition, task: args.task, claimed: false };
      const queue = pendingChildMounts.get(parentId) ?? [];
      queue.push(pending);
      pendingChildMounts.set(parentId, queue);
      let activation;
      try {
        activation = await ctx.subagents.startActivation({
          provider: "spawn",
          label: definition.name,
          request: {
            parent: exec.agent,
            prompt: [{ type: "text", text: args.task }],
            ...(agentOptions ? { agentOptions } : {}),
          },
          signal: exec.signal,
          delivery: "parent",
        });
      } catch (error) {
        const remaining = (pendingChildMounts.get(parentId) ?? []).filter((entry) => entry !== pending);
        if (remaining.length === 0) pendingChildMounts.delete(parentId);
        else pendingChildMounts.set(parentId, remaining);
        throw error;
      }
      const child = ctx.agents.get(activation.childId);
      if (!child) {
        await activation.dispose();
        throw new Error("The delegated child is unavailable before agent composition");
      }
      const existingMount = childMountPromises.get(child.session.id);
      if (existingMount) {
        try {
          await existingMount;
        } catch (error) {
          await activation.dispose();
          throw new Error(`Agent composition failed before the child's first step: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        const remaining = (pendingChildMounts.get(parentId) ?? []).filter((entry) => entry !== pending);
        if (remaining.length === 0) pendingChildMounts.delete(parentId);
        else pendingChildMounts.set(parentId, remaining);
        const boundary = ctx.agents.turnBoundaryOf(child.session);
        if (boundary.lastStepStartSeq !== null) {
          await activation.dispose();
          throw new Error("The delegated child started before its agent composition could be applied");
        }
        const mount = deps.mountAgent(child, definition).then(() => undefined);
        childMountPromises.set(child.session.id, mount);
        try {
          await mount;
        } catch (error) {
          childMountPromises.delete(child.session.id);
          await activation.dispose();
          throw new Error(`Agent composition failed before the child's first step: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { childId: String(activation.childId), agent: definition.id };
    },
  });
  ctx.effect(() => ctx.tools.register(delegate), "paseo-agent-definition.delegate");

  ctx.effect(() => () => {
    closed = true;
    lifetime.abort();
    clearTimeout(timer);
    for (const state of sessions.values()) {
      state.closed = true;
      if (state.rootMount) void state.rootMount();
      void disposeMcpMounts(state);
    }
    pending.clear();
    sessions.clear();
    caches.clear();
    catalogDigests.clear();
    warningState.clear();
  });

  const acpMcpServersFrom = (params) => {
    if (!Array.isArray(params?.mcpServers)) return [];
    const normalize = deps.normalizeMcpServerName ?? normalizeMcpServerName;
    const servers = [];
    for (const entry of params.mcpServers) {
      if (!isRecord(entry) || typeof entry.name !== "string") continue;
      try {
        servers.push({
          name: entry.name,
          serverName: normalize(entry.name),
          transport: typeof entry.type === "string" ? entry.type : "stdio",
        });
      } catch {}
    }
    return servers;
  };

  const promptTextFrom = (params) => {
    if (!Array.isArray(params?.prompt)) return "";
    return params.prompt
      .filter((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n")
      .trim();
  };

  const readable = transport.readable.pipeThrough(new TransformStream({
    async transform(message, controller) {
      if (!isRecord(message) || !("method" in message)) {
        controller.enqueue(message);
        return;
      }
      if ("id" in message) {
        const params = isRecord(message.params) ? message.params : {};
        if (message.method === "session/new") {
          pending.set(message.id, {
            method: message.method,
            cwd: params.cwd,
            agent: requestedAgentFrom(params),
            acpMcpServers: acpMcpServersFrom(params),
          });
        } else if (message.method === "session/resume" || message.method === "session/close") {
          pending.set(message.id, {
            method: message.method,
            sessionId: params.sessionId,
            agent: requestedAgentFrom(params),
            acpMcpServers: acpMcpServersFrom(params),
          });
        } else if (message.method === "session/set_config_option") {
          if (params.configId === "agent") {
            await setAgent(message.id, params);
            return;
          }
          const state = sessions.get(params.sessionId);
          if (state && (params.configId === "model" || params.configId === "reasoning_effort")) {
            await state.queue.catch(() => {});
          }
          pending.set(message.id, {
            method: message.method,
            sessionId: params.sessionId,
            configId: params.configId,
          });
        } else if (message.method === "session/prompt") {
          const text = promptTextFrom(params);
          const mcpMatch = /^\/mcp(?:\s+(.*))?$/is.exec(text);
          if (mcpMatch && typeof params.sessionId === "string" && sessions.has(params.sessionId)) {
            await handleMcpCommand(message.id, params.sessionId, mcpMatch[1] ?? "");
            return;
          }
          await refreshSession(params.sessionId);
        }
      }
      controller.enqueue(message);
    },
  }));

  const writable = new WritableStream({
    async write(message) {
      let openedSessionId;
      if (isRecord(message) && "id" in message && !("method" in message)) {
        const request = pending.get(message.id);
        pending.delete(message.id);
        if (request) {
          try {
            if (request.method === "session/new" && isRecord(message.result)) {
              const sessionId = message.result.sessionId;
              if (typeof sessionId === "string") {
                const cwd = typeof request.cwd === "string" ? request.cwd : process.cwd();
                await attachAgent(sessionId, cwd, message.result, undefined, request.agent, false, {
                  acpMcpServers: request.acpMcpServers,
                });
                openedSessionId = sessionId;
              }
            } else if (request.method === "session/resume" && isRecord(message.result)) {
              const sessionId = typeof message.result.sessionId === "string"
                ? message.result.sessionId
                : request.sessionId;
              if (typeof sessionId === "string") {
                const agent = ctx.agents.get(sessionId);
                const cwd = agent ? await ctx.workingDirectory.ensure(agent) : process.cwd();
                const existing = sessions.get(sessionId);
                await attachAgent(sessionId, cwd, message.result, existing, request.agent, true, {
                  acpMcpServers: request.acpMcpServers,
                });
                openedSessionId = sessionId;
              }
            } else if (request.method === "session/set_config_option" && isRecord(message.result)) {
              const state = sessions.get(request.sessionId);
              if (state) {
                state.configOptions = Array.isArray(message.result.configOptions)
                  ? message.result.configOptions
                  : state.configOptions;
                state.agentOption = deps.agentConfigOption(state.agents, state.agentValue);
                state.configOptions = mergeAgentOption(state.configOptions, state.agentOption);
                if (request.configId === "model" || request.configId === "reasoning_effort") {
                  state.baseSelection = modelSelectionFromOptions(state.configOptions) ?? state.baseSelection;
                }
                message.result.configOptions = state.configOptions;
              }
            } else if (request.method === "session/close" && request.sessionId) {
              const state = sessions.get(request.sessionId);
              if (state) {
                state.closed = true;
                if (state.rootMount) await state.rootMount();
                await disposeMcpMounts(state);
              }
              sessions.delete(request.sessionId);
              catalogDigests.delete(request.sessionId);
              warningState.delete(request.sessionId);
            }
          } catch (error) {
            await send({
              jsonrpc: "2.0",
              id: message.id,
              error: {
                code: -32602,
                message: error instanceof Error ? error.message : String(error),
              },
            });
            return;
          }
        }
      } else if (isRecord(message) && message.method === "session/update" && isRecord(message.params)) {
        const params = message.params;
        const state = sessions.get(params.sessionId);
        if (state && isRecord(params.update) && params.update.sessionUpdate === "config_option_update") {
          state.configOptions = Array.isArray(params.update.configOptions)
            ? params.update.configOptions
            : state.configOptions;
          state.agentOption = deps.agentConfigOption(state.agents, state.agentValue);
          state.configOptions = mergeAgentOption(state.configOptions, state.agentOption);
          params.update.configOptions = state.configOptions;
        }
      }
      await send(message);
      // ACP clients must know the native session id before receiving commands.
      if (openedSessionId) {
        await refreshSkills(openedSessionId);
        await publishConfig(openedSessionId);
      }
    },
    close: () => writer.close(),
    abort: (reason) => writer.abort(reason),
  });

  acp.apply(ctx, {
    ...config,
    stream: { readable, writable },
  });
}
