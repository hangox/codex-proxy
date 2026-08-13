/**
 * Anthropic Messages API route handler.
 * POST /v1/messages — compatible with Claude Code CLI and other Anthropic clients.
 */

import { Hono, type Context } from "hono";
import type { StatusCode } from "hono/utils/http-status";
import { AnthropicCountTokensRequestSchema, AnthropicMessagesRequestSchema } from "../types/anthropic.js";
import type { AnthropicCountTokensRequest, AnthropicErrorBody, AnthropicErrorType, AnthropicMessagesRequest } from "../types/anthropic.js";
import type { AccountPool } from "../auth/account-pool.js";
import type { CookieJar } from "../proxy/cookie-jar.js";
import type { ProxyPool } from "../proxy/proxy-pool.js";
import { translateAnthropicToCodexRequest } from "../translation/anthropic-to-codex.js";
import {
  streamCodexToAnthropic,
  collectCodexToAnthropicResponse,
} from "../translation/codex-to-anthropic.js";
import { getConfig } from "../config.js";
import { parseModelName, buildDisplayModelName } from "../models/model-store.js";
import { enqueueLogEntry } from "../logs/entry.js";
import { getRealClientIp } from "../utils/get-real-client-ip.js";
import { randomUUID } from "crypto";
import {
  handleProxyRequest,
} from "./shared/proxy-handler.js";
import { handleDirectRequest } from "./shared/direct-request-handler.js";
import type { FormatAdapter, FormatCollectTranslatorResult } from "./shared/proxy-handler-types.js";
import { extractAnthropicClientConversationId } from "./shared/anthropic-session-id.js";
import type { UpstreamRouter } from "../proxy/upstream-router.js";
import type { CodexInputItem, CodexResponsesRequest } from "../proxy/codex-types.js";
import { withRetry } from "../utils/retry.js";
import { buildCodexCompactRequest, executeCompact, releaseCompactLease } from "./shared/codex-compact-service.js";
import { summarizeRequestForLog } from "../logs/request-summary.js";
import {
  isPromptTooLongLike,
  normalizePromptTooLongMessage,
} from "../proxy/prompt-too-long-error.js";

function makeError(
  type: AnthropicErrorType,
  message: string,
): AnthropicErrorBody {
  return { type: "error", error: { type, message } };
}

function checkProxyApiKey(c: Context, accountPool: AccountPool): Response | null {
  const config = getConfig();
  if (!config.server.proxy_api_key) return null;

  const xApiKey = c.req.header("x-api-key");
  const authHeader = c.req.header("Authorization");
  const bearerKey = authHeader?.replace("Bearer ", "");
  const providedKey = xApiKey ?? bearerKey;

  if (!providedKey || !accountPool.validateProxyApiKey(providedKey)) {
    c.status(401);
    return c.json(makeError("authentication_error", "Invalid API key"));
  }

  return null;
}

function estimateTextTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;

  const cjkMatches = trimmed.match(/[\u3400-\u9fff\uf900-\ufaff]/g);
  const cjkCount = cjkMatches?.length ?? 0;
  const nonCjkCount = Math.max(0, trimmed.length - cjkCount);

  return Math.ceil(nonCjkCount / 4) + cjkCount;
}

function estimateUnknownTokens(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return estimateTextTokens(value);
  if (typeof value === "number" || typeof value === "boolean") {
    return estimateTextTokens(String(value));
  }
  if (Array.isArray(value)) {
    return value.reduce((sum, item) => sum + estimateUnknownTokens(item), 0) + value.length;
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).reduce(
      (sum, [key, item]) => sum + estimateTextTokens(key) + estimateUnknownTokens(item),
      2,
    );
  }
  return estimateTextTokens(String(value));
}

function estimateMessageContentTokens(content: AnthropicMessagesRequest["messages"][number]["content"]): number {
  if (typeof content === "string") return estimateTextTokens(content);
  return content.reduce((sum, block) => sum + estimateUnknownTokens(block), 0);
}

function estimateCountTokens(req: AnthropicCountTokensRequest): number {
  const modelTokens = estimateTextTokens(req.model);
  const systemTokens = req.system ? estimateUnknownTokens(req.system) + 4 : 0;
  const messageTokens = req.messages.reduce(
    (sum, message) =>
      sum +
      4 +
      estimateTextTokens(message.role) +
      estimateMessageContentTokens(message.content),
    0,
  );
  const toolTokens = (req.tools ?? []).reduce(
    (sum, tool) => sum + 16 + estimateUnknownTokens(tool),
    0,
  );
  const toolChoiceTokens = req.tool_choice ? estimateUnknownTokens(req.tool_choice) : 0;
  const thinkingTokens = req.thinking ? estimateUnknownTokens(req.thinking) : 0;

  return Math.max(1, modelTokens + systemTokens + messageTokens + toolTokens + toolChoiceTokens + thinkingTokens + 3);
}

function makeAnthropicProtocolError(status: number, message: string): AnthropicErrorBody {
  if (isPromptTooLongLike(message)) {
    return makeError("invalid_request_error", normalizePromptTooLongMessage(message));
  }
  return makeError(status === 429 ? "rate_limit_error" : "api_error", message);
}

function extractMessageText(content: AnthropicMessagesRequest["messages"][number]["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((block) => {
      if ("type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
        return block.text;
      }
      return "";
    })
    .join("\n");
}

const CLAUDE_CODE_COMPACT_PREAMBLE = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.";
const CLAUDE_CODE_COMPACT_OUTPUT_RULE = "Your entire response must be plain text: an <analysis> block followed by a <summary> block.";
const CLAUDE_CODE_COMPACT_TASK_MARKERS = [
  "Your task is to create a detailed summary of the conversation so far",
  "Your task is to create a detailed summary of the recent messages",
];
const CLAUDE_CODE_COMPACT_TRAILER = "REMINDER: Do NOT call any tools. Respond with plain text only";

/** 仅匹配 Claude Code 经典 compact 的稳定、多重指纹，避免误桥接普通总结请求。 */
export function isClaudeCodeCompactRequest(req: AnthropicMessagesRequest): boolean {
  if (req.stream !== true || req.messages.length < 2) return false;
  const message = req.messages.at(-1);
  if (!message || message.role !== "user") return false;
  const text = extractMessageText(message.content);
  return text.startsWith(CLAUDE_CODE_COMPACT_PREAMBLE)
    && text.includes(CLAUDE_CODE_COMPACT_OUTPUT_RULE)
    && CLAUDE_CODE_COMPACT_TASK_MARKERS.some((marker) => text.includes(marker))
    && text.includes(CLAUDE_CODE_COMPACT_TRAILER);
}

function formatCollectedAnthropicResponse(
  collected: FormatCollectTranslatorResult,
): Response {

  const message = collected.response as {
    id: string;
    type: "message";
    role: "assistant";
    content: Array<Record<string, unknown>>;
    model: string;
    stop_reason: string | null;
    stop_sequence: string | null;
    usage: Record<string, unknown>;
  };
  let body = formatAnthropicSse("message_start", {
    type: "message_start",
    message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } },
  });
  message.content.forEach((block, index) => {
    body += formatAnthropicSse("content_block_start", {
      type: "content_block_start",
      index,
      content_block: block.type === "text"
        ? { type: "text", text: "" }
        : block.type === "thinking"
          ? { type: "thinking", thinking: "" }
          : block,
    });
    if (block.type === "text" && typeof block.text === "string") {
      body += formatAnthropicSse("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "text_delta", text: block.text },
      });
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      body += formatAnthropicSse("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "thinking_delta", thinking: block.thinking },
      });
    }
    body += formatAnthropicSse("content_block_stop", { type: "content_block_stop", index });
  });
  body += formatAnthropicSse("message_delta", {
    type: "message_delta",
    delta: { stop_reason: message.stop_reason, stop_sequence: message.stop_sequence },
    usage: message.usage,
  });
  body += formatAnthropicSse("message_stop", { type: "message_stop" });
  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

async function tryClaudeCodeCompactBridge(options: {
  c: Context;
  req: AnthropicMessagesRequest;
  codexRequest: CodexResponsesRequest;
  displayModel: string;
  fmt: FormatAdapter;
  accountPool: AccountPool;
  cookieJar?: CookieJar;
  proxyPool?: ProxyPool;
  requestId: string;
}): Promise<Response | null> {
  const { c, req, codexRequest, displayModel, fmt, accountPool, cookieJar, proxyPool, requestId } = options;
  if (!getConfig().model.claude_code_compact_bridge || !isClaudeCodeCompactRequest(req)) return null;

  const summaryPromptItem = codexRequest.input.at(-1);
  if (!summaryPromptItem || !("role" in summaryPromptItem) || summaryPromptItem.role !== "user") return null;

  const abortController = new AbortController();
  c.req.raw.signal.addEventListener("abort", () => abortController.abort(), { once: true });
  let lease: Awaited<ReturnType<typeof executeCompact>> | null = null;
  try {
    const compactSource: CodexResponsesRequest = {
      ...codexRequest,
      input: codexRequest.input.slice(0, -1),
      useWebSocket: false,
    };
    lease = await executeCompact({
      accountPool,
      cookieJar,
      proxyPool,
      request: buildCodexCompactRequest(compactSource),
      signal: abortController.signal,
      tag: "MessagesCompactBridge",
      requestId,
    });

    const renderRequest: CodexResponsesRequest = {
      ...codexRequest,
      input: [...lease.result.output, summaryPromptItem] as CodexInputItem[],
      tools: [],
      tool_choice: "none",
      parallel_tool_calls: false,
      useWebSocket: false,
    };
    delete renderRequest.previous_response_id;
    console.log(`[MessagesCompactBridge] rid=${requestId.slice(0, 8)} phase=render_start entry=${lease.entryId} items=${renderRequest.input.length}`);
    const renderResponse = await withRetry(
      () => lease!.api.createResponse(renderRequest, abortController.signal),
      { tag: "MessagesCompactBridgeRender" },
    );
    const collected = await fmt.collectTranslator({
      api: lease.api,
      response: renderResponse,
      model: displayModel,
    });
    releaseCompactLease(accountPool, lease, collected.usage);
    console.log(`[MessagesCompactBridge] rid=${requestId.slice(0, 8)} phase=render_end entry=${lease.entryId}`);
    return formatCollectedAnthropicResponse(collected);
  } catch (error) {
    if (lease) releaseCompactLease(accountPool, lease);
    if (abortController.signal.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[MessagesCompactBridge] rid=${requestId.slice(0, 8)} fallback=ordinary reason=${message}`);
    return null;
  }
}

function isAgentTeamSilentInitialization(req: AnthropicMessagesRequest): boolean {
  const message = req.messages.at(-1);
  if (!message) return false;
  if (message.role !== "user") return false;

  const text = extractMessageText(message.content);
  if (!text.includes("<teammate-message")) return false;
  if (!text.includes("本条初始化消息的处理规则")) return false;
  if (!text.includes("这是一条初始化消息")) return false;
  if (!text.includes("直接停止输出")) return false;

  // 真实任务会附带 mailbox JSON；初始化规则说明里的文字示例不能算。
  return !/\{\s*"type"\s*:\s*"task_assignment"/.test(text);
}

function makeEmptyAnthropicMessage(model: string) {
  return {
    id: `msg_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
    type: "message" as const,
    role: "assistant" as const,
    content: [],
    model,
    stop_reason: "end_turn" as const,
    stop_sequence: null,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
    },
  };
}

function formatAnthropicSse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function formatAnthropicStreamError(status: number, message: string): string {
  return formatAnthropicSse("error", makeAnthropicProtocolError(status, message));
}

function makeSilentInitializationResponse(req: AnthropicMessagesRequest, model: string): Response {
  const message = makeEmptyAnthropicMessage(model);
  if (!req.stream) {
    return Response.json(message);
  }

  const body =
    formatAnthropicSse("message_start", { type: "message_start", message }) +
    formatAnthropicSse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: message.usage,
    }) +
    formatAnthropicSse("message_stop", { type: "message_stop" });

  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

function makeAnthropicFormat(wantThinking: boolean): FormatAdapter {
  return {
    tag: "Messages",
    noAccountStatus: 529 as StatusCode,
    formatNoAccount: () =>
      makeError(
        "overloaded_error",
        "No available accounts. All accounts are expired or rate-limited.",
      ),
    format429: (msg) => makeError("rate_limit_error", msg),
    formatError: (status, msg) => makeAnthropicProtocolError(status, msg),
    formatStreamError: (status, msg) => formatAnthropicStreamError(status, msg),
    streamTranslator: ({
      api,
      response,
      model,
      onUsage,
      onResponseId,
      onResponseCompleted,
      usageHint,
      onResponseMetadata,
    }) =>
      streamCodexToAnthropic(api, response, model, onUsage, onResponseId, wantThinking, usageHint, onResponseMetadata, onResponseCompleted),
    collectTranslator: ({
      api,
      response,
      model,
      usageHint,
      onResponseMetadata,
    }) =>
      collectCodexToAnthropicResponse(api, response, model, wantThinking, usageHint, onResponseMetadata),
  };
}

export function createMessagesRoutes(
  accountPool: AccountPool,
  cookieJar?: CookieJar,
  proxyPool?: ProxyPool,
  upstreamRouter?: UpstreamRouter,
): Hono {
  const app = new Hono();

  app.post("/v1/messages/count_tokens", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      c.status(400);
      return c.json(
        makeError("invalid_request_error", "Invalid JSON in request body"),
      );
    }

    const parsed = AnthropicCountTokensRequestSchema.safeParse(body);
    if (!parsed.success) {
      c.status(400);
      return c.json(
        makeError("invalid_request_error", `Invalid request: ${parsed.error.message}`),
      );
    }

    const authError = checkProxyApiKey(c, accountPool);
    if (authError) return authError;

    return c.json({ input_tokens: estimateCountTokens(parsed.data) });
  });

  app.post("/v1/messages", async (c) => {
    // Parse request
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      c.status(400);
      return c.json(
        makeError("invalid_request_error", "Invalid JSON in request body"),
      );
    }
    const parsed = AnthropicMessagesRequestSchema.safeParse(body);
    if (!parsed.success) {
      c.status(400);
      return c.json(
        makeError("invalid_request_error", `Invalid request: ${parsed.error.message}`),
      );
    }
    const req = parsed.data;

    const routeMatch = upstreamRouter?.resolveMatch(req.model);
    const allowUnauthenticated = routeMatch?.kind === "api-key" || routeMatch?.kind === "adapter";

    // Auth check
    if (!allowUnauthenticated && !accountPool.hasAnyActiveAccount()) {
      c.status(401);
      return c.json(
        makeError("authentication_error", "Not authenticated. Please login first at /"),
      );
    }

    const authError = checkProxyApiKey(c, accountPool);
    if (authError) return authError;

    const clientConversationId = extractAnthropicClientConversationId(
      req,
      c.req.header("x-claude-code-session-id"),
    );

    const wantThinking = req.thinking?.type === "enabled" || req.thinking?.type === "adaptive";
    const displayModel = buildDisplayModelName(parseModelName(req.model));
    const fmt = makeAnthropicFormat(wantThinking);

    const requestId = c.get("requestId") ?? randomUUID().slice(0, 8);
    enqueueLogEntry({
      requestId,
      direction: "ingress",
      method: c.req.method,
      path: c.req.path,
      model: req.model,
      stream: !!req.stream,
      request: summarizeRequestForLog("messages", req, {
        ip: getRealClientIp(c, getConfig()?.server?.trust_proxy ?? false),
        headers: Object.fromEntries(c.req.raw.headers.entries()),
      }),
    });

    if (isAgentTeamSilentInitialization(req)) {
      enqueueLogEntry({
        requestId,
        direction: "egress",
        method: "POST",
        path: "/codex/responses",
        model: displayModel,
        provider: "codex",
        status: 200,
        latencyMs: 0,
        stream: req.stream,
        request: {
          model: req.model,
          stream: req.stream,
          bypass: "agent-team-silent-initialization",
        },
      });
      console.log(`[Messages] rid=${requestId.slice(0, 8)} | agent-team silent initialization bypass`);
      return makeSilentInitializationResponse(req, displayModel);
    }

    const codexRequest = translateAnthropicToCodexRequest(req, undefined, {
      injectHostedWebSearch: !allowUnauthenticated,
      mapClaudeCodeWebSearch: !allowUnauthenticated && clientConversationId !== null,
    });
    // CODEX_PROXY_DISABLE_WS=1 临时绕开 ws 路径上游阻断（incident 2026-05-07）
    if (!allowUnauthenticated && process.env.CODEX_PROXY_DISABLE_WS !== "1") {
      codexRequest.useWebSocket = true;
    }
    const proxyReq = {
      codexRequest,
      model: displayModel,
      isStreaming: req.stream,
      clientConversationId: clientConversationId ?? undefined,
    };

    if (routeMatch?.kind === "api-key" || routeMatch?.kind === "adapter") {
      const directModel = routeMatch.resolvedModel ?? req.model;
      const directReq = {
        ...proxyReq,
        model: directModel,
        codexRequest: { ...codexRequest, model: directModel },
      };
      return handleDirectRequest({ c, upstream: routeMatch.adapter, req: directReq, fmt });
    }

    const compactBridgeResponse = await tryClaudeCodeCompactBridge({
      c,
      req,
      codexRequest,
      displayModel,
      fmt,
      accountPool,
      cookieJar,
      proxyPool,
      requestId,
    });
    if (compactBridgeResponse) return compactBridgeResponse;

    return handleProxyRequest({ c, accountPool, cookieJar, req: proxyReq, fmt, proxyPool });
  });

  return app;
}
