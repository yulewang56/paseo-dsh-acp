import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function exactString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function finiteNumber(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function outputText(output: unknown): string | undefined {
  if (typeof output === "string") return output;
  const record = asRecord(output);
  if (!record) return undefined;
  return exactString(record, "output", "text", "content", "result");
}

function shellExitCode(output: unknown): number | undefined {
  const record = asRecord(output);
  if (record) {
    const code = finiteNumber(record, "exitCode", "exit_code");
    if (code !== undefined) return code;
  }
  if (typeof output === "string") {
    const match = /\[exit code:\s*(-?\d+)\]\s*$/.exec(output);
    if (match) {
      const code = Number(match[1]);
      if (Number.isInteger(code)) return code;
    }
  }
  return undefined;
}

function strReplaceEditorDetail(
  args: Record<string, unknown>,
  output: unknown,
): ProviderToolCallDetail | undefined {
  const filePath = nonEmptyString(args, "path", "file_path", "filePath");
  const command = nonEmptyString(args, "command");
  if (!filePath || !command) return undefined;
  if (command === "view") {
    const content = outputText(output);
    let offset: number | undefined;
    let limit: number | undefined;
    if (Array.isArray(args.view_range) && args.view_range.length >= 2) {
      const start = args.view_range[0];
      const end = args.view_range[1];
      if (typeof start === "number" && Number.isFinite(start) && start > 0) {
        offset = start;
        if (typeof end === "number" && Number.isFinite(end) && end >= start) {
          limit = end - start + 1;
        }
      }
    }
    return {
      type: "read",
      filePath,
      ...(content !== undefined ? { content } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  }
  if (command === "create") {
    const content = exactString(args, "file_text", "content");
    return {
      type: "write",
      filePath,
      ...(content !== undefined ? { content } : {}),
    };
  }
  if (command === "str_replace" || command === "insert") {
    const oldString = exactString(args, "old_str", "old_string", "oldString");
    const newString = exactString(args, "new_str", "new_string", "newString");
    return {
      type: "edit",
      filePath,
      ...(oldString !== undefined ? { oldString } : {}),
      ...(newString !== undefined ? { newString } : {}),
    };
  }
  return undefined;
}

/**
 * Maps DSH built-in tool calls (which DSH ACP reports with generic `kind: "other"`)
 * into structured Paseo tool-call details so live turns and replayed history
 * render identically in Paseo and timeline plugins.
 */
export function dshToolCallDetail(
  name: string,
  input: unknown,
  output: unknown,
): ProviderToolCallDetail | undefined {
  const args = asRecord(input);
  if (!args) return undefined;
  switch (name.trim().toLowerCase()) {
    case "bash":
    case "pwsh": {
      const command = nonEmptyString(args, "command");
      if (!command) return undefined;
      const cwd = nonEmptyString(args, "workdir", "cwd");
      const text = outputText(output);
      const exitCode = shellExitCode(output);
      return {
        type: "shell",
        command,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(text !== undefined ? { output: text } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      };
    }
    case "read":
    case "read_image": {
      const filePath = nonEmptyString(args, "file_path", "filePath", "path", "file");
      if (!filePath) return undefined;
      const content = outputText(output);
      const offset = finiteNumber(args, "offset", "line");
      const limit = finiteNumber(args, "limit");
      return {
        type: "read",
        filePath,
        ...(content !== undefined ? { content } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };
    }
    case "write": {
      const filePath = nonEmptyString(args, "file_path", "filePath", "path", "file");
      if (!filePath) return undefined;
      const content = exactString(args, "content", "file_text");
      return {
        type: "write",
        filePath,
        ...(content !== undefined ? { content } : {}),
      };
    }
    case "edit": {
      const filePath = nonEmptyString(args, "file_path", "filePath", "path", "file");
      if (!filePath) return undefined;
      const oldString = exactString(args, "old_string", "oldString", "old_str", "oldText");
      const newString = exactString(args, "new_string", "newString", "new_str", "newText");
      const unifiedDiff = exactString(args, "unifiedDiff");
      return {
        type: "edit",
        filePath,
        ...(oldString !== undefined ? { oldString } : {}),
        ...(newString !== undefined ? { newString } : {}),
        ...(unifiedDiff !== undefined ? { unifiedDiff } : {}),
      };
    }
    case "str_replace_editor":
      return strReplaceEditorDetail(args, output);
    case "grep": {
      const query = nonEmptyString(args, "pattern", "query");
      if (!query) return undefined;
      const content = outputText(output);
      return {
        type: "search",
        query,
        toolName: "grep",
        ...(content !== undefined ? { content } : {}),
      };
    }
    case "glob": {
      const query = nonEmptyString(args, "pattern", "query");
      if (!query) return undefined;
      const content = outputText(output);
      return {
        type: "search",
        query,
        toolName: "glob",
        ...(content !== undefined ? { content } : {}),
      };
    }
    case "web_search": {
      const queries = Array.isArray(args.queries)
        ? args.queries.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        : [];
      const query = queries.length > 0 ? queries.join(", ") : nonEmptyString(args, "query");
      if (!query) return undefined;
      const content = outputText(output);
      return {
        type: "search",
        query,
        toolName: "web_search",
        ...(content !== undefined ? { content } : {}),
      };
    }
    case "web_fetch": {
      const url = nonEmptyString(args, "url");
      if (!url) return undefined;
      const result = outputText(output);
      const prompt = nonEmptyString(args, "prompt");
      return {
        type: "fetch",
        url,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(result !== undefined ? { result } : {}),
      };
    }
    default:
      return undefined;
  }
}
