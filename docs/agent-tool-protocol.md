# Agent tool-call text recovery

The reported answer contained a DeepSeek DSML `calls` envelope in the assistant's
text channel. The OpenAI-compatible Pi adapter only treated structured `tool_calls`
as calls, so the envelope was displayed as prose and no passage was read.

The provider adapter now normalizes complete DSML envelopes into Pi tool calls.
It buffers protocol prefixes across stream chunks, validates names and arguments
against the active tool definitions, and hands execution to the existing harness.
The parser accepts one or two matching ASCII or fullwidth vertical bars around
`DSML`, including tags such as `<｜｜DSML｜｜ calls>`. It accepts horizontal spacing
before tag names and preserves string arguments verbatim.
Malformed, truncated, quoted, unknown or disallowed calls fail with
`llm_tool_protocol`; mixed native/DSML calls are rejected to avoid duplicate work.
No extra retry or model call is added. Existing authorization, tool/model budgets,
usage accounting, cancellation and durable replay remain in force.

This conversion applies only to the current provider response, never user input,
book text, tool results or saved history. The UI also hides protocol markup in old
saved answers and identifies those answers as interrupted; it does not rerun them.

The screenshot also exposed a context ambiguity: a right-page selection could be
sent alongside the left page's reading position. The client now sends the selected
passage's position. `read_book_passage` accepts its EPUB path and resolves it within
the authorized book, taking precedence over a conflicting numeric reader index.
An absent or ambiguous path returns a tool error instead of guessing another
chapter. Prompts distinguish server indexes, reader indexes and printed chapter
numbers, and ask the model to verify passage text because parser offsets can differ.

Regression coverage includes character-by-character DSML streaming, real harness
tool execution and a cited follow-up answer, persisted history, usage records,
malformed-call errors, path/index disagreement, right-page selection context, and
saved-answer rendering. Model responses are mocked: tests do not spend API credits
or change production user conversations. Upstream generation remains variable;
unsupported protocol variants fail explicitly rather than being executed loosely.

## Tool-budget handoff to prose synthesis

Multi-chapter synthesis queries could previously trip `llm_tool_protocol` mid-answer
when `answerCalls < 4` cut off after three tool rounds while still sending declared
tool schemas and `tool_choice: "none"` without a trailing synthesis notice. Because
the provider compatibility layer folds system messages to the head of the transcript
(`supportsMidConvoSystemMessages: false`), DeepSeek could emit `<｜DSML｜calls>` in
prose while tools were disallowed. `readerModels` now permits up to four tool rounds
(`answerCalls < LIMITS.modelCalls - 1`, leaving calls 5–6 inside `LIMITS.modelCalls`
for synthesis/compaction), warns the model on its final tool round, and on `!canUseTools`
removes active tool schemas, omits `tool_choice`, flattens prior `tool_calls`/`tool`
entries into plain retrieved-evidence user turns, and appends a trailing synthesis
instruction at the end of the conversation. Any DSML emitted while tools are
disabled continues to fail closed with `llm_tool_protocol`.

## Personal reading notes access (`get_reading_notes`)

`userPrompt` passes numeric client `selectionRange` (`chapter`, `start`, `end`) when `selection.anchor` carries a valid range, and `readerModels` attaches any live overlapping D1 `selectionNotes` directly onto the current user turn prompt. `get_reading_notes` reads the authenticated user's own `notes` and `annotations` from D1 (excluding `judou` clause marks without notes, and deleting books), sorting written notes ahead of highlight-only marks so pagination never hides notes behind highlights, and hints client chapter numbers on offset-only chapter mismatches. It defaults to the active book, accepts `bookId` for another owned book on the shelf or `allBooks: true` across the user's shelf, and filters by `chapter`/`chapterHref`, overlapping `[start, end]`, `tag`, `query`, and `includeHighlights`. Client-side `AskPanel` flushes pending/in-flight annotation saves before starting `/api/ask`, while `readerModels` and `SUMMARY_PROMPT` override obsolete multi-turn refusals claiming notes or highlights cannot be read.
