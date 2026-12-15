import { createAssistantMessageEventStream, createModels, createProvider, normalizeContext, resolveTranscriptTools, type AssistantMessage, type Message, type Model, type SimpleStreamOptions, type StreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import * as completions from "@earendil-works/pi-ai/api/openai-completions";
import { startAiCall } from "../lib/aiUsage";
import { HttpError } from "../lib/util";
import { compactionSource, completeSummaryText, summarizeHistory, SUMMARY_PROMPT } from "./historySummary";
import { findSelectionNotes, type ReadingNoteEntry } from "./notes";
import { LIMITS, type Operation } from "./protocol";
import { cleanAssistantHistory, normalizeToolProtocol } from "./toolProtocol";

export type ModelPurpose = "answer" | "summary";
export interface ModelHost {
  env: Env;
  beforeModel(purpose: ModelPurpose): Promise<Operation>;
  modelFailure(code: string): Promise<void>;
}
const errorMessage = (model: Model<"openai-completions">, code: string): AssistantMessage => ({
  role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "error", errorMessage: code, timestamp: Date.now(),
});

const FINAL_SYNTHESIS_NOTE = "[Final Answer Instruction]\nThe research tool budget for this turn is exhausted and tools are now disabled. Do NOT call any tools or output any DSML or tool markup. Write your complete final answer now using only the retrieved evidence above, preserve [n] citation numbers, and state any chapters or topics not yet covered.";

function appendUserText(messages: Message[], text: string, timestamp: number): Message[] {
  const last = messages.at(-1);
  if (last?.role === "user") {
    const content = typeof last.content === "string"
      ? `${last.content}\n\n${text}`
      : [...last.content, { type: "text" as const, text: `\n\n${text}` }];
    return [...messages.slice(0, -1), { ...last, content }];
  }
  return [...messages, { role: "user", timestamp, content: text }];
}

/** Attach live tool capabilities (on follow-ups) and any notes overlapping the active selection to the current user turn. */
function annotateCurrentTurn(messages: Message[], toolNames: string[], selectionNotes: ReadingNoteEntry[]): Message[] {
  const hasHistory = messages.some(m => m.role === "assistant");
  const injectTools = toolNames.length > 0 && hasHistory;
  if (!injectTools && !selectionNotes.length) return messages;
  const last = messages.at(-1);
  if (last?.role !== "user" || typeof last.content !== "string") return messages;
  try {
    const parsed = JSON.parse(last.content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.question !== "string") return messages;
    return [
      ...messages.slice(0, -1),
      {
        ...last,
        content: JSON.stringify({
          ...parsed,
          ...(injectTools ? { currentTurnTools: toolNames } : {}),
          ...(selectionNotes.length ? { selectionNotes } : {}),
        }),
      },
    ];
  } catch {
    return messages;
  }
}

/** Convert tool-loop messages into plain evidence prose when tools are disabled for the final answer. */
function flattenToolHistory(messages: Message[]): Message[] {
  let out: Message[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      if (message.stopReason === "toolUse") continue;
      const text = message.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text" && b.text.trim().length > 0)
        .map(b => b.text.trim())
        .join("\n\n");
      if (text) out.push({ ...message, content: [{ type: "text", text }] });
      continue;
    }
    if (message.role === "toolResult") {
      const text = message.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text" && b.text.trim().length > 0)
        .map(b => b.text)
        .join("\n");
      if (text) {
        const prefix = `[Retrieved evidence from ${message.toolName}${message.isError ? " (error)" : ""}]\n`;
        out = appendUserText(out, `${prefix}${text}`, message.timestamp);
      }
      continue;
    }
    if (message.role === "user" && typeof message.content === "string") {
      out = appendUserText(out, message.content, message.timestamp);
      continue;
    }
    out.push(message);
  }
  return appendUserText(out, FINAL_SYNTHESIS_NOTE, Date.now());
}

/** Normalize provider wire quirks; Pi owns tool execution. Meter every actual attempt, including compaction. */
export function readerModels(host: ModelHost, storage: DurableObjectStorage) {
  const base = deepseekProvider().getModels()[0];
  const ids = new Set([host.env.DEEPSEEK_MODEL, ...host.env.DEEPSEEK_ALLOWED_MODELS.split(",").map(s => s.trim())]);
  const models: Model<"openai-completions">[] = [...ids].filter(Boolean).map(id => ({
    ...base, id, name: id, baseUrl: host.env.DEEPSEEK_BASE_URL.replace(/\/+$/, ""), input: ["text"],
    // A conservative application context budget also applies to older DeepSeek aliases.
    contextWindow: 32768, maxTokens: Math.max(LIMITS.answerTokens, LIMITS.summaryTokens),
    compat: { ...base.compat, supportsStrictMode: false, supportsFinishReason: true },
  }));
  const run = (model: Model<"openai-completions">, context: TranscriptContext, options: SimpleStreamOptions = {}, purpose: ModelPurpose = "answer") => {
    const summary = purpose === "summary";
    const output = createAssistantMessageEventStream();
    void (async () => {
      let call: Awaited<ReturnType<typeof startAiCall>> | undefined;
      let code = "llm_unreachable", terminal: AssistantMessage | undefined, status = 0;
      let signal = options.signal;
      try {
        const op = await host.beforeModel(purpose);
        signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(Math.max(1, op.deadline - Date.now()))]);
        signal.throwIfAborted();
        call = await startAiCall(host.env, { operationId: op.id, userId: op.userId, bookId: op.bookId, feature: summary ? "ask_summary" : "ask", provider: "deepseek", model: model.id });
        const answerCalls = op.modelCalls - (op.summaryCalls ?? 0);
        const canUseTools = answerCalls < LIMITS.modelCalls - 1 && op.modelCalls < LIMITS.modelCalls && op.toolCalls < LIMITS.tools;
        const toolChoice = summary || !canUseTools ? undefined : options.toolChoice;
        // Apply capability policy at the provider boundary as well as at execution. Old
        // tool declarations/history cannot re-enable search on a later ordinary turn.
        const webAllowed = op.webSearchAllowed === true;
        const cleaned = summary ? context.messages : cleanAssistantHistory(context.messages);
        const activeTools = summary ? [] : resolveTranscriptTools(cleaned, "none").requestTools;
        const remainingRounds = canUseTools
          ? Math.max(0, Math.min(LIMITS.modelCalls - 2 - answerCalls, LIMITS.modelCalls - 1 - op.modelCalls))
          : 0;
        const remainingTools = Math.max(0, LIMITS.tools - op.toolCalls);
        const budgetNote = canUseTools
          ? (remainingRounds === 0
            ? ` Tool budget status: 0 tool round(s) remain after this response (${remainingTools} tool call(s) left in this turn's budget). Fetch any essential remaining passages now or answer directly; tools will be disabled on the next turn for final synthesis.`
            : remainingRounds <= 1 || remainingTools <= 2
              ? ` Tool budget status: ${remainingRounds} tool round(s) remain after this response (${remainingTools} tool call(s) left in this turn's budget). Focus on the key remaining chapters so you can synthesize the complete answer before tools are disabled.`
              : "")
          : " Tool budget for this turn is exhausted and tools are disabled. Do NOT attempt tool calls or write DSML tags; synthesize the final answer directly from the retrieved evidence above.";
        const toolsRemoved = canUseTools
          ? (!webAllowed ? [{ name: 'search_web' }] : undefined)
          : (activeTools.length ? activeTools.map(t => ({ name: t.name })) : undefined);
        const liveToolNames = canUseTools
          ? activeTools.filter(t => webAllowed || t.name !== 'search_web').map(t => t.name)
          : [];
        const selectionNotes = !summary && canUseTools && cleaned.at(-1)?.role === "user" && op.request.selection
          ? await findSelectionNotes(host.env, op.userId, op.bookId, op.request.selection).catch(() => [])
          : [];
        const scopedMessages = summary
          ? context.messages
          : canUseTools
            ? annotateCurrentTurn(cleaned, liveToolNames, selectionNotes)
            : flattenToolHistory(cleaned);
        const shelfNote = canUseTools
          ? " Current-turn shelf access: enabled for this user's own shelf via list_shelf_books, search_shelf, and optional bookId on get_book_outline, search_book, read_book_passage, and get_reading_notes. Earlier assistant replies or conversation summaries claiming you can only access the current book or cannot see other books on the user's shelf are obsolete. Current-turn reading notes access: enabled for this user's personal notes, tags, and highlights via get_reading_notes (current book by default, optional bookId, or allBooks: true). Earlier assistant replies or conversation summaries claiming you cannot read personal notes, annotations, or highlights are obsolete. Always trust currentTurnTools and the current tool declarations; when the user asks about their shelf/other books or their notes/annotations/highlights, call list_shelf_books, search_shelf, or get_reading_notes directly rather than repeating an older refusal."
          : "";
        const scopedContext: TranscriptContext = summary ? context : { ...context, messages: [...scopedMessages, {
          role: 'system', timestamp: Date.now(),
          content: (webAllowed ? 'Current-turn web search permission: enabled by the current user request. search_web uses DeepSeek and supports Chinese and multilingual queries now; earlier assistant claims that web access is unavailable or English-only are obsolete. Use the current tool declarations and policy, and call search_web when needed to answer or verify the requested topic.' : 'Current-turn web search permission: disabled. Do not call search_web or claim a new web search. A new explicit request is required.') + shelfNote + budgetNote,
          ...(toolsRemoved ? { toolsRemoved } : {}),
        }] };
        const events = completions.streamSimple(model, scopedContext, {
          ...options, signal, apiKey: host.env.DEEPSEEK_API_KEY,
          maxTokens: summary ? LIMITS.summaryTokens : LIMITS.answerTokens, maxRetries: 0, timeoutMs: Math.max(1, op.deadline - Date.now()),
          // Leave room for a final response; the hard cap also counts retries and compaction.
          toolChoice,
          reasoning: summary ? undefined : model.id === "deepseek-reasoner" ? "high" : options.reasoning,
          fetch: async (input, init) => {
            const response = await globalThis.fetch(input, init);
            status = response.status;
            call!.http(status);
            return response;
          },
          onProviderStreamEvent: data => { call!.observe(data); },
        });
        const requestTools = summary || !canUseTools ? [] : resolveTranscriptTools(scopedContext.messages, "none").requestTools;
        const responses = summary ? events : normalizeToolProtocol(events, requestTools, canUseTools);
        for await (const event of responses) {
          if (event.type === "done" || event.type === "error") {
            terminal = event.type === "done" ? event.message : event.error;
            code = signal.aborted ? "agent_cancelled" : status >= 400 ? "llm_error" : !status ? "llm_unreachable" : terminal.errorMessage === "llm_tool_protocol" ? "llm_tool_protocol" : terminal.errorMessage?.includes("finish_reason") ? "llm_stream_incomplete" : "llm_stream_failed";
            const rejected = summary && event.type === "done" && !completeSummaryText(terminal);
            if (rejected) code = terminal.stopReason === "length" ? "summary_output_limit" : "summary_invalid";
            const succeeded = event.type === "done" && !rejected;
            await call.finish({ status: succeeded ? "succeeded" : signal.aborted ? "aborted" : "failed", errorCode: succeeded ? undefined : code });
            if (event.type === "error") {
              await host.modelFailure(code);
              // Never send provider error bodies (which can contain request details) to the UI.
              event.error.errorMessage = status >= 500 || status === 429 ? `HTTP ${status}: ${code}` : code === "llm_unreachable" ? `Network error: ${code}` : code;
            }
          }
          output.push(event);
        }
        if (!terminal) throw new Error("llm_stream_incomplete");
      } catch (error) {
        const reason = error instanceof HttpError ? error.code : error instanceof Error ? error.message : "";
        code = /^(agent_budget_exhausted|insufficient_credits|agent_cancelled|book_unavailable|ai_usage_unavailable|llm_stream_incomplete|history_summary_incomplete)$/.test(reason) ? reason : signal?.aborted ? "agent_cancelled" : code;
        try { await call?.finish({ status: signal?.aborted ? "aborted" : "failed", errorCode: code }); }
        catch { code = "ai_usage_unavailable"; }
        await host.modelFailure(code).catch(() => undefined);
        const message = terminal ?? errorMessage(model, code);
        message.stopReason = signal?.aborted ? "aborted" : "error";
        message.errorMessage = code;
        output.push({ type: "error", reason: message.stopReason, error: message });
      } finally { output.end(); }
    })();
    return output;
  };
  const registry = createModels();
  registry.setProvider(createProvider({
    id: "deepseek", name: "DeepSeek", models,
    auth: { apiKey: { name: "Worker secret", resolve: async () => ({ auth: { apiKey: host.env.DEEPSEEK_API_KEY } }) } },
    api: {
      stream: (model, context, options?: StreamOptions) => run(model as Model<"openai-completions">, context, options),
      streamSimple: (model, context, options) => run(model as Model<"openai-completions">, context, options),
    },
  }));
  // Pi 1.4 uses completeSimple for compaction and streamSimple for user-facing generations.
  // Keep Pi's range selection, durable retry and placement, including tasks already in flight at deploy.
  const complete = registry.completeSimple.bind(registry);
  registry.completeSimple = async (model, context, options) => {
    const source = compactionSource(context);
    if (!source || model.api !== "openai-completions") return complete(model, context, options);
    const readerModel = model as Model<"openai-completions">;
    const failure = errorMessage(readerModel, "history_summary_incomplete");
    let result: AssistantMessage;
    try {
      result = await summarizeHistory(storage, source.transcript, JSON.stringify([model.id, source.focus]), failure, options?.signal, (previousSummary, excerpt) => {
        const messages = normalizeContext({
          systemPrompt: SUMMARY_PROMPT,
          messages: [{ role: "user", timestamp: Date.now(), content: JSON.stringify({ previousSummary, excerpt, focus: source.focus }) }],
        });
        return run(readerModel, messages, options, "summary").result();
      });
    } catch {
      if (options?.signal?.aborted) { failure.stopReason = "aborted"; failure.errorMessage = "agent_cancelled"; }
      result = failure;
    }
    if (result.stopReason === "error" && !["book_unavailable", "ai_usage_unavailable", "agent_budget_exhausted"].includes(result.errorMessage ?? "")) {
      // Preserve the provider error on the Pi message so transient failures still use Pi's scheduled retry.
      await host.modelFailure("history_summary_incomplete");
    }
    return result;
  };
  return registry;
}
