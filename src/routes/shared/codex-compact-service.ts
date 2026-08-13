import type { AccountPool } from "../../auth/account-pool.js";
import { CodexApiError } from "../../proxy/codex-api.js";
import type { CodexApi } from "../../proxy/codex-api.js";
import type { CookieJar } from "../../proxy/cookie-jar.js";
import type {
  CodexCompactRequest,
  CodexCompactResponse,
  CodexInputItem,
  CodexResponsesRequest,
} from "../../proxy/codex-types.js";
import type { ProxyPool } from "../../proxy/proxy-pool.js";
import type { UsageInfo } from "../../translation/codex-event-extractor.js";
import { withRetry } from "../../utils/retry.js";
import { acquireAccount, releaseAccount } from "./account-acquisition.js";
import { handleCodexApiError } from "./proxy-error-handler.js";
import { buildCodexApi } from "./proxy-handler-utils.js";
import { staggerIfNeeded } from "./proxy-stagger.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildCodexCompactRequestFromBody(
  body: Record<string, unknown>,
  model: string,
): CodexCompactRequest {
  const request: CodexCompactRequest = {
    model,
    input: Array.isArray(body.input) ? body.input as CodexInputItem[] : [],
    instructions: typeof body.instructions === "string" ? body.instructions : "",
  };
  if (Array.isArray(body.tools) && body.tools.length > 0) request.tools = body.tools;
  if (typeof body.parallel_tool_calls === "boolean") request.parallel_tool_calls = body.parallel_tool_calls;
  if (isRecord(body.reasoning)) {
    const reasoning: { effort?: string; summary?: string } = {};
    if (typeof body.reasoning.effort === "string") reasoning.effort = body.reasoning.effort;
    if (typeof body.reasoning.summary === "string") reasoning.summary = body.reasoning.summary;
    if (Object.keys(reasoning).length > 0) request.reasoning = reasoning;
  }
  if (isRecord(body.text) && isRecord(body.text.format) && typeof body.text.format.type === "string") {
    request.text = {
      format: {
        type: body.text.format.type as "text" | "json_object" | "json_schema",
        ...(typeof body.text.format.name === "string" ? { name: body.text.format.name } : {}),
        ...(isRecord(body.text.format.schema) ? { schema: body.text.format.schema } : {}),
        ...(typeof body.text.format.strict === "boolean" ? { strict: body.text.format.strict } : {}),
      },
    };
  }
  return request;
}

export function buildCodexCompactRequest(
  source: CodexResponsesRequest,
  input: CodexInputItem[] = source.input,
): CodexCompactRequest {
  return {
    model: source.model,
    input,
    instructions: source.instructions ?? "",
    ...(source.tools?.length ? { tools: source.tools } : {}),
    ...(source.parallel_tool_calls !== undefined ? { parallel_tool_calls: source.parallel_tool_calls } : {}),
    ...(source.reasoning ? { reasoning: source.reasoning } : {}),
    ...(source.text ? { text: source.text } : {}),
  };
}

export interface CompactLease {
  result: CodexCompactResponse;
  api: CodexApi;
  entryId: string;
  released: Set<string>;
}

export function releaseCompactLease(
  accountPool: AccountPool,
  lease: CompactLease,
  usage?: UsageInfo,
): void {
  releaseAccount(accountPool, lease.entryId, usage, lease.released);
}

export class CompactServiceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly useFormat429 = false,
  ) {
    super(message);
    this.name = "CompactServiceError";
  }
}

export interface ExecuteCompactOptions {
  accountPool: AccountPool;
  cookieJar?: CookieJar;
  proxyPool?: ProxyPool;
  request: CodexCompactRequest;
  signal: AbortSignal;
  tag: string;
  requestId?: string;
  usageOnRelease?: UsageInfo;
}

/**
 * Execute compact with the normal account classification/retry policy. On success the
 * account lease remains held so the caller can render opaque output with the same API.
 */
export async function executeCompact(options: ExecuteCompactOptions): Promise<CompactLease> {
  const { accountPool, cookieJar, proxyPool, request, signal, tag, requestId, usageOnRelease } = options;
  const triedEntryIds: string[] = [];
  const released = new Set<string>();
  let modelRetried = false;
  let acquired = acquireAccount(accountPool, request.model, undefined, tag);
  if (!acquired) throw new CompactServiceError("No available accounts. All accounts are expired or rate-limited.", 503);

  let entryId = acquired.entryId;
  let api = buildCodexApi(acquired.token, acquired.accountId, cookieJar, entryId, proxyPool);
  triedEntryIds.push(entryId);

  for (;;) {
    await staggerIfNeeded(acquired.prevSlotMs);
    const started = Date.now();
    console.log(`[${tag}] rid=${requestId?.slice(0, 8) ?? "-"} phase=compact_start entry=${entryId} items=${request.input.length}`);
    try {
      const result = await withRetry(() => api.createCompactResponse(request, signal), { tag });
      console.log(`[${tag}] rid=${requestId?.slice(0, 8) ?? "-"} phase=compact_end entry=${entryId} items=${result.output.length} latency_ms=${Date.now() - started}`);
      return { result, api, entryId, released };
    } catch (error) {
      if (!(error instanceof CodexApiError)) {
        releaseAccount(accountPool, entryId, usageOnRelease, released);
        throw error;
      }
      const decision = handleCodexApiError(error, accountPool, entryId, request.model, tag, modelRetried, cookieJar);
      if (decision.action === "respond") {
        releaseAccount(accountPool, entryId, usageOnRelease, released);
        throw new CompactServiceError(decision.message, decision.status);
      }
      if (decision.releaseBeforeRetry) releaseAccount(accountPool, entryId, usageOnRelease, released);
      if (decision.markModelRetried) modelRetried = true;
      acquired = acquireAccount(accountPool, request.model, triedEntryIds, tag);
      if (!acquired) {
        releaseAccount(accountPool, entryId, usageOnRelease, released);
        throw new CompactServiceError(decision.message, decision.status, decision.useFormat429 === true);
      }
      entryId = acquired.entryId;
      triedEntryIds.push(entryId);
      api = buildCodexApi(acquired.token, acquired.accountId, cookieJar, entryId, proxyPool);
      console.log(`[${tag}] rid=${requestId?.slice(0, 8) ?? "-"} phase=compact_retry entry=${entryId}`);
    }
  }
}
