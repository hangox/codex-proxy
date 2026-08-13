/**
 * E2E tests for POST /v1/messages (Anthropic Messages API format).
 *
 * Translation details (tool calls, thinking blocks, cache tokens) are covered
 * by unit tests in src/translation/; this file focuses on:
 *   - Anthropic SSE event structure (message_start, content_block_*, message_delta)
 *   - Anthropic JSON response structure
 *   - Anthropic-specific error format
 *   - Auth flow
 */

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  setTransportPost,
  resetTransportState,
  getMockTransport,
  getLastTransportBody,
  makeTransportResponse,
  makeErrorTransportResponse,
} from "@helpers/e2e-setup.js";
import { buildTextStreamChunks } from "@helpers/sse.js";
import { getConfig } from "@src/config.js";
import { createValidJwt } from "@helpers/jwt.js";

import { Hono } from "hono";
import { requestId } from "@src/middleware/request-id.js";
import { errorHandler } from "@src/middleware/error-handler.js";
import { createMessagesRoutes } from "@src/routes/messages.js";
import { createModelRoutes } from "@src/routes/models.js";
import { createWebRoutes } from "@src/routes/web.js";
import { AccountPool } from "@src/auth/account-pool.js";
import { CookieJar } from "@src/proxy/cookie-jar.js";
import { ProxyPool } from "@src/proxy/proxy-pool.js";
import { loadStaticModels } from "@src/models/model-store.js";

interface TestContext {
  app: Hono;
  accountPool: AccountPool;
  cookieJar: CookieJar;
  proxyPool: ProxyPool;
}

let ctx: TestContext;

function buildApp(opts?: { noAccount?: boolean }): TestContext {
  loadStaticModels();
  const accountPool = new AccountPool();
  const cookieJar = new CookieJar();
  const proxyPool = new ProxyPool();

  if (!opts?.noAccount) {
    accountPool.addAccount(createValidJwt({
      accountId: "acct-e2e-msg",
      email: "msg@test.com",
      planType: "plus",
    }));
  }

  const app = new Hono();
  app.use("*", requestId);
  app.use("*", errorHandler);
  app.route("/", createMessagesRoutes(accountPool, cookieJar, proxyPool));
  app.route("/", createModelRoutes());
  app.route("/", createWebRoutes(accountPool));

  return { app, accountPool, cookieJar, proxyPool };
}

beforeEach(() => {
  resetTransportState();
  setTransportPost(async () =>
    makeTransportResponse(buildTextStreamChunks("resp_msg_1", "Hello!")),
  );
  vi.mocked(getMockTransport().post).mockClear();
  ctx = buildApp();
});

afterEach(() => {
  ctx.cookieJar.destroy();
  ctx.proxyPool.destroy();
  ctx.accountPool.destroy();
});

function messagesRequest(body: unknown) {
  return ctx.app.request("/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function countTokensRequest(body: unknown) {
  return ctx.app.request("/v1/messages/count_tokens?beta=true", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function defaultBody(overrides?: Record<string, unknown>) {
  return {
    model: "codex",
    max_tokens: 1024,
    messages: [{ role: "user", content: "Hello" }],
    stream: false,
    ...overrides,
  };
}

function claudeCodeCompactPrompt(): string {
  return [
    "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.",
    "- Your entire response must be plain text: an <analysis> block followed by a <summary> block.",
    "Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions.",
    "REMINDER: Do NOT call any tools. Respond with plain text only — an <analysis> block followed by a <summary> block.",
  ].join("\n\n");
}

function parseAnthropicSSE(text: string): Array<{ event: string; data: unknown }> {
  const results: Array<{ event: string; data: unknown }> = [];
  const lines = text.split("\n");
  let currentEvent = "";
  for (const line of lines) {
    if (line.startsWith("event: ")) currentEvent = line.slice(7);
    else if (line.startsWith("data: ")) {
      try { results.push({ event: currentEvent, data: JSON.parse(line.slice(6)) }); } catch { /* skip */ }
      currentEvent = "";
    }
  }
  return results;
}

// ── Tests ────────────────────────────────────────────────────────────

describe("E2E: POST /v1/messages", () => {
  it("count_tokens: returns local Anthropic-compatible token estimate without upstream call", async () => {
    const res = await countTokensRequest({
      model: "gpt-5.5",
      messages: [{ role: "user", content: "hello from Claude Code" }],
      tools: [{
        name: "Read",
        description: "Read a file from the local workspace",
        input_schema: {
          type: "object",
          properties: {
            file_path: { type: "string" },
          },
          required: ["file_path"],
        },
      }],
      betas: ["token-efficient-tools-2025-02-19"],
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { input_tokens?: unknown };
    expect(typeof body.input_tokens).toBe("number");
    expect(body.input_tokens).toBeGreaterThan(0);
    expect(body.input_tokens).toBeLessThan(500);
    expect(getMockTransport().post).not.toHaveBeenCalled();
  });

  it("count_tokens: works without an authenticated Codex account", async () => {
    const noAuth = buildApp({ noAccount: true });
    try {
      const res = await noAuth.app.request("/v1/messages/count_tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gpt-5.5",
          messages: [{ role: "user", content: "count only" }],
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json() as { input_tokens?: unknown };
      expect(typeof body.input_tokens).toBe("number");
      expect(body.input_tokens).toBeGreaterThan(0);
    } finally {
      noAuth.cookieJar.destroy();
      noAuth.proxyPool.destroy();
      noAuth.accountPool.destroy();
    }
  });

  it("count_tokens: invalid requests return Anthropic error shape", async () => {
    const res = await countTokensRequest({
      model: "gpt-5.5",
      messages: [],
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { type: string; error: { type: string } };
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("invalid_request_error");
  });

  // ── Anthropic SSE format ───────────────────────────────────────

  it("streaming: full Anthropic SSE event sequence", async () => {
    const res = await messagesRequest(defaultBody({ stream: true }));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");

    const events = parseAnthropicSSE(await res.text());
    const eventTypes = events.map((e) => e.event);

    expect(eventTypes).toContain("message_start");
    expect(eventTypes).toContain("content_block_start");
    expect(eventTypes).toContain("content_block_delta");
    expect(eventTypes).toContain("content_block_stop");
    expect(eventTypes).toContain("message_delta");
    expect(eventTypes).toContain("message_stop");

    // message_start has correct structure
    const msgStart = events.find((e) => e.event === "message_start")!.data as Record<string, unknown>;
    const message = msgStart.message as Record<string, unknown>;
    expect(message.role).toBe("assistant");
    expect(message.type).toBe("message");

    // message_delta has stop_reason
    const msgDelta = events.find((e) => e.event === "message_delta")!.data as Record<string, unknown>;
    expect((msgDelta.delta as Record<string, unknown>).stop_reason).toBe("end_turn");
  });

  it("streaming: agent-team silent initialization returns empty message without upstream call", async () => {
    const initPrompt = [
      '<teammate-message teammate_id="team-lead">',
      "你是 G审查员，属于 team codemaker-review-2026-05-08。",
      "## 本条初始化消息的处理规则",
      "这是一条初始化消息，**不是任务**。",
      "- 不要调用任何工具",
      "- 不要回复 \"ready\" 或类似确认",
      "- 直接停止输出，让本轮自然结束并进入 idle",
      "</teammate-message>",
    ].join("\n");

    const res = await messagesRequest(defaultBody({
      stream: true,
      messages: [{ role: "user", content: initPrompt }],
    }));

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    expect(getMockTransport().post).not.toHaveBeenCalled();

    const events = parseAnthropicSSE(await res.text());
    expect(events.map((e) => e.event)).toEqual([
      "message_start",
      "message_delta",
      "message_stop",
    ]);
    const msgStart = events[0].data as { message: { content: unknown[] } };
    expect(msgStart.message.content).toEqual([]);
  });

  it("streaming: agent-team silent initialization appended to existing history returns empty message without upstream call", async () => {
    const initPrompt = [
      '<teammate-message teammate_id="team-lead">',
      "你是 G快审员，属于 team codex-hook-merge-0508。",
      "## 本条初始化消息的处理规则",
      "这是一条初始化消息，**不是任务**。",
      "- 不要调用任何工具",
      "- 不要 SendMessage",
      "- 不要回复 \"ready\"",
      "- 直接停止输出，让本轮自然结束并进入 idle",
      "</teammate-message>",
    ].join("\n");

    const res = await messagesRequest(defaultBody({
      stream: true,
      messages: [
        { role: "user", content: "Previous question" },
        { role: "assistant", content: "Previous answer" },
        { role: "user", content: initPrompt },
      ],
    }));

    expect(res.status).toBe(200);
    expect(getMockTransport().post).not.toHaveBeenCalled();

    const events = parseAnthropicSSE(await res.text());
    expect(events.map((e) => e.event)).toEqual([
      "message_start",
      "message_delta",
      "message_stop",
    ]);
  });

  it("streaming: agent-team initialization with task assignment still calls upstream", async () => {
    const initWithAssignment = [
      '<teammate-message teammate_id="team-lead">',
      "## 本条初始化消息的处理规则",
      "这是一条初始化消息，**不是任务**。",
      "直接停止输出",
      "{\"type\":\"task_assignment\",\"taskId\":\"task-1\"}",
      "</teammate-message>",
    ].join("\n");

    const res = await messagesRequest(defaultBody({
      stream: true,
      messages: [{ role: "user", content: initWithAssignment }],
    }));

    expect(res.status).toBe(200);
    const events = parseAnthropicSSE(await res.text());
    expect(events.map((e) => e.event)).toContain("content_block_delta");
  });

  describe("Claude Code compact bridge", () => {
    beforeEach(() => {
      getConfig().model.claude_code_compact_bridge = false;
    });

    afterEach(() => {
      getConfig().model.claude_code_compact_bridge = false;
    });

    it("disabled: preserves the ordinary single-call path", async () => {
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      setTransportPost(async (url, _headers, body) => {
        calls.push({ url, body: JSON.parse(body) as Record<string, unknown> });
        return makeTransportResponse(buildTextStreamChunks("resp_disabled", "ordinary summary"));
      });

      const res = await messagesRequest(defaultBody({
        stream: true,
        messages: [
          { role: "user", content: "Original task" },
          { role: "assistant", content: "Original answer" },
          { role: "user", content: claudeCodeCompactPrompt() },
        ],
      }));

      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toContain("/codex/responses");
      expect(calls[0].url).not.toContain("/compact");
      expect((calls[0].body.input as unknown[])).toHaveLength(3);
    });

    it("enabled: compacts history then renders opaque output with the same signal", async () => {
      getConfig().model.claude_code_compact_bridge = true;
      const calls: Array<{ url: string; body: Record<string, unknown>; signal?: AbortSignal }> = [];
      setTransportPost(async (url, _headers, body, signal) => {
        const parsedBody = JSON.parse(body) as Record<string, unknown>;
        calls.push({ url, body: parsedBody, signal });
        if (url.endsWith("/codex/responses/compact")) {
          return makeErrorTransportResponse(200, JSON.stringify({
            output: [{ type: "compaction_summary", encrypted_content: "opaque-summary" }],
          }));
        }
        return makeTransportResponse(buildTextStreamChunks("resp_render", "<summary>Rendered summary</summary>", {
          input_tokens: 23,
          output_tokens: 7,
        }));
      });

      const res = await messagesRequest(defaultBody({
        stream: true,
        messages: [
          { role: "user", content: "Original task" },
          { role: "assistant", content: "Original answer" },
          { role: "user", content: claudeCodeCompactPrompt() },
        ],
      }));

      expect(res.status).toBe(200);
      const events = parseAnthropicSSE(await res.text());
      expect(events.map((event) => event.event)).toEqual([
        "message_start",
        "content_block_start",
        "content_block_delta",
        "content_block_stop",
        "message_delta",
        "message_stop",
      ]);
      const delta = events.find((event) => event.event === "content_block_delta")?.data as {
        delta: { text: string };
      };
      expect(delta.delta.text).toContain("Rendered summary");

      expect(calls).toHaveLength(2);
      expect(calls[0].url).toContain("/codex/responses/compact");
      expect(calls[1].url).toContain("/codex/responses");
      expect(calls[1].url).not.toContain("/compact");
      expect(calls[0].signal).toBe(calls[1].signal);
      expect(calls[0].body.input).toEqual([
        { role: "user", content: "Original task" },
        { role: "assistant", content: "Original answer" },
      ]);
      expect(calls[1].body.input).toEqual([
        { type: "compaction_summary", encrypted_content: "opaque-summary" },
        { role: "user", content: claudeCodeCompactPrompt() },
      ]);
      expect(calls[1].body.tools).toEqual([]);
      expect(calls[1].body.tool_choice).toBe("none");
      expect(calls[1].body.parallel_tool_calls).toBe(false);
    });

    it("enabled: compact failure safely falls back to the ordinary request", async () => {
      getConfig().model.claude_code_compact_bridge = true;
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      setTransportPost(async (url, _headers, body) => {
        calls.push({ url, body: JSON.parse(body) as Record<string, unknown> });
        if (url.endsWith("/codex/responses/compact")) {
          return makeErrorTransportResponse(400, JSON.stringify({ error: "compact rejected" }));
        }
        return makeTransportResponse(buildTextStreamChunks("resp_fallback", "ordinary fallback"));
      });

      const res = await messagesRequest(defaultBody({
        stream: true,
        messages: [
          { role: "user", content: "Original task" },
          { role: "assistant", content: "Original answer" },
          { role: "user", content: claudeCodeCompactPrompt() },
        ],
      }));

      expect(res.status).toBe(200);
      expect(await res.text()).toContain("ordinary fallback");
      expect(calls).toHaveLength(2);
      expect(calls[0].url).toContain("/compact");
      expect(calls[1].url).not.toContain("/compact");
      expect((calls[1].body.input as unknown[])).toHaveLength(3);
    });

    it("hot toggle: switches bridge behavior in the same app process", async () => {
      const calls: string[] = [];
      setTransportPost(async (url) => {
        calls.push(url);
        if (url.endsWith("/codex/responses/compact")) {
          return makeErrorTransportResponse(200, JSON.stringify({
            output: [{ type: "compaction_summary", encrypted_content: "opaque-hot" }],
          }));
        }
        return makeTransportResponse(buildTextStreamChunks(`resp_${calls.length}`, "hot summary"));
      });
      const body = defaultBody({
        stream: true,
        messages: [
          { role: "user", content: "Original task" },
          { role: "assistant", content: "Original answer" },
          { role: "user", content: claudeCodeCompactPrompt() },
        ],
      });

      await (await messagesRequest(body)).text();
      getConfig().model.claude_code_compact_bridge = true;
      await (await messagesRequest(body)).text();
      getConfig().model.claude_code_compact_bridge = false;
      await (await messagesRequest(body)).text();

      expect(calls.filter((url) => url.endsWith("/codex/responses/compact"))).toHaveLength(1);
      expect(calls).toHaveLength(4);
    });

    it("does not bridge a near-match missing the Claude Code trailer", async () => {
      getConfig().model.claude_code_compact_bridge = true;
      const nearMatch = claudeCodeCompactPrompt().replace(
        "REMINDER: Do NOT call any tools. Respond with plain text only — an <analysis> block followed by a <summary> block.",
        "Please summarize now.",
      );

      const res = await messagesRequest(defaultBody({
        stream: true,
        messages: [
          { role: "user", content: "Original task" },
          { role: "assistant", content: "Original answer" },
          { role: "user", content: nearMatch },
        ],
      }));

      expect(res.status).toBe(200);
      expect(getLastTransportBody()).toContain("Please summarize now");
      expect(getLastTransportBody()).not.toContain("compaction_summary");
    });
  });

  // ── Anthropic JSON format ──────────────────────────────────────

  it("non-streaming: Anthropic message structure", async () => {
    const res = await messagesRequest(defaultBody());
    expect(res.status).toBe(200);

    const body = await res.json() as Record<string, unknown>;
    expect(body.type).toBe("message");
    expect(body.role).toBe("assistant");
    expect(body.stop_reason).toBe("end_turn");

    const content = body.content as Array<Record<string, unknown>>;
    expect(content[0].type).toBe("text");
    expect(content[0].text).toContain("Hello!");

    const usage = body.usage as Record<string, unknown>;
    expect(typeof usage.input_tokens).toBe("number");
    expect(typeof usage.output_tokens).toBe("number");
  });

  it("uses Claude Code session id as prompt_cache_key", async () => {
    const res = await ctx.app.request("/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-claude-code-session-id": "claude-code-session-123",
      },
      body: JSON.stringify(defaultBody({
        messages: [{ role: "user", content: "Start a project task" }],
      })),
    });
    expect(res.status).toBe(200);

    const transportBody = getLastTransportBody();
    if (!transportBody) {
      throw new Error("Expected upstream transport body to be captured");
    }

    const upstreamRequest = JSON.parse(transportBody) as { prompt_cache_key?: unknown };
    expect(upstreamRequest.prompt_cache_key).toBe("claude-code-session-123");
  });

  // ── Anthropic error format ─────────────────────────────────────

  it("upstream 429: Anthropic error envelope", async () => {
    setTransportPost(async () =>
      makeErrorTransportResponse(429, JSON.stringify({ detail: "Rate limited" })),
    );

    const res = await messagesRequest(defaultBody());
    expect(res.status).toBe(429);

    const body = await res.json() as { type: string; error: { type: string } };
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("rate_limit_error");
  });

  it("upstream context_length_exceeded: returns Prompt is too long for Claude Code recovery", async () => {
    let attempts = 0;
    setTransportPost(async () => {
      attempts++;
      return makeErrorTransportResponse(502, JSON.stringify({
        error: {
          type: "context_length_exceeded",
          code: "context_length_exceeded",
          message: "Your input exceeds the context window",
        },
      }));
    });

    const res = await messagesRequest(defaultBody());
    expect(res.status).toBe(400);

    const body = await res.json() as { type: string; error: { type: string; message: string } };
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toContain("Prompt is too long");
    expect(attempts).toBe(1);
  });

  it("upstream 500: retries then returns api_error", async () => {
    // Count attempts at the underlying transport (covers both WS and HTTP
    // paths; messages.ts forces useWebSocket=true, so withRetry retries the
    // WS attempt 3x rather than falling back to HTTP).
    const post = vi.fn(async () =>
      makeErrorTransportResponse(500, JSON.stringify({ detail: "Internal error" })),
    );
    setTransportPost(post);

    const res = await messagesRequest(defaultBody());
    expect(res.status).toBe(500);

    const body = await res.json() as { type: string; error: { type: string } };
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("api_error");
    expect(post).toHaveBeenCalledTimes(3);
  }, 10_000);

  // ── Auth ───────────────────────────────────────────────────────

  it("no accounts: returns 401 authentication_error", async () => {
    const noAuth = buildApp({ noAccount: true });
    try {
      const res = await noAuth.app.request("/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(defaultBody()),
      });
      expect(res.status).toBe(401);

      const body = await res.json() as { type: string; error: { type: string } };
      expect(body.type).toBe("error");
      expect(body.error.type).toBe("authentication_error");
    } finally {
      noAuth.cookieJar.destroy();
      noAuth.proxyPool.destroy();
      noAuth.accountPool.destroy();
    }
  });

  it("all accounts rate-limited: returns 529 overloaded_error, not 401", async () => {
    const app = buildApp({ noAccount: true });
    try {
      const id = app.accountPool.addAccount(createValidJwt({
        accountId: "acct-messages-rl",
        email: "messages-rl@test.com",
        planType: "plus",
      }));
      app.accountPool.applyRateLimit429(id, { retryAfterSec: 3600 });

      const res = await app.app.request("/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(defaultBody()),
      });
      expect(res.status).toBe(529);

      const body = await res.json() as { type: string; error: { type: string } };
      expect(body.type).toBe("error");
      expect(body.error.type).toBe("overloaded_error");
    } finally {
      app.cookieJar.destroy();
      app.proxyPool.destroy();
      app.accountPool.destroy();
    }
  });
});
