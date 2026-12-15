import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readerAgent } from "../src/agent/protocol";
import { buildEpub, Client, makeEnv, mockFetch, parseSse, resetDb, sseStream, toolStream } from "./helpers";

beforeEach(resetDb);
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
  vi.restoreAllMocks();
});

async function uploadBook(client: Client, opts: { title: string; ch1Topic: string; ch2Topic: string }) {
  const form = new FormData();
  form.set("file", new File([buildEpub(opts)], `${opts.title}.epub`));
  const res = await client.fetch("/api/books", { method: "POST", body: form });
  expect(res.status).toBe(202);
  const { book } = (await res.json()) as { book: { id: string; title: string } };
  return book;
}

describe("user-scoped reading notes agent tool (get_reading_notes)", () => {
  it("reads inline notes, tags, highlights, and selectionRange with zero embedding cost and strict tenant isolation", async () => {
    const te = makeEnv();
    const aliceClient = new Client(te);
    const bobClient = new Client(te);
    const { user: alice } = await aliceClient.login("alice-notes@example.com");
    await bobClient.login("bob-notes@example.com");

    const book1 = await uploadBook(aliceClient, { title: "Tolling Bell", ch1Topic: "cabinet", ch2Topic: "congress" });
    const book2 = await uploadBook(aliceClient, { title: "Constitutional Notes", ch1Topic: "executive", ch2Topic: "judiciary" });
    const bobBook = await uploadBook(bobClient, { title: "Bob Private Notes", ch1Topic: "secret", ch2Topic: "private" });

    // Book 1: written note linked to highlight + highlight-only mark + judou slash
    const annRes = await aliceClient.fetch(`/api/books/${book1.id}/annotations`, {
      method: "POST",
      json: {
        kind: "highlight",
        color: "#ffe066",
        anchor: { chapter: 1, start: 100, end: 180, quote: "大约10点，国会领导人也加入了进来。" },
        text: "大约10点，国会领导人也加入了进来。",
      },
    });
    expect(annRes.status).toBe(201);
    const { annotation: ann1 } = (await annRes.json()) as { annotation: { id: string } };

    const noteRes = await aliceClient.fetch(`/api/books/${book1.id}/notes`, {
      method: "POST",
      json: {
        id: `n_${ann1.id}`,
        annotationId: ann1.id,
        text: "内阁--支持总统，属于行政序列\n国会--众议院/参议院，属于立法序列",
        anchor: { chapter: 1, start: 100, end: 180, rot: 0, tags: ["宪法", "立法"] },
      },
    });
    expect(noteRes.status).toBe(201);

    // Highlight without note
    await aliceClient.fetch(`/api/books/${book1.id}/annotations`, {
      method: "POST",
      json: {
        kind: "underline",
        color: "#8ccbff",
        anchor: { chapter: 2, start: 10, end: 40, quote: "纯划线无笔记" },
        text: "纯划线无笔记",
      },
    });

    // Judou clause mark (must be ignored even with includeHighlights: true)
    await aliceClient.fetch(`/api/books/${book1.id}/annotations`, {
      method: "POST",
      json: {
        kind: "judou",
        anchor: { chapter: 1, start: 102, end: 103 },
        text: "约",
      },
    });

    // Note on book2 (cross-book search)
    const ann2Res = await aliceClient.fetch(`/api/books/${book2.id}/annotations`, {
      method: "POST",
      json: { kind: "highlight", color: "#9be58b", anchor: { chapter: 0, start: 20, end: 60 }, text: "国会监督权" },
    });
    const { annotation: ann2 } = (await ann2Res.json()) as { annotation: { id: string } };
    await aliceClient.fetch(`/api/books/${book2.id}/notes`, {
      method: "POST",
      json: {
        id: `n_${ann2.id}`,
        annotationId: ann2.id,
        text: "对比国会与内阁权力边界",
        anchor: { chapter: 0, start: 20, end: 60, rot: 0, tags: ["宪法"] },
      },
    });

    // Bob's private note (must never leak to Alice)
    await bobClient.fetch(`/api/books/${bobBook.id}/notes`, {
      method: "POST",
      json: {
        text: "Bob秘密笔记：国会机密",
        anchor: { chapter: 0, start: 0, end: 20, quote: "Bob secret passage", tags: ["宪法"] },
      },
    });

    const scope = { userId: alice.id, bookId: book1.id, threadId: "default" };
    await runInDurableObject(readerAgent(te.env, scope), (instance) => {
      Object.assign((instance as unknown as { env: Env }).env, te.env);
    });

    const toolPayloads: Record<string, unknown>[] = [];
    let finalFlattenedEvidence = "";
    let firstPromptSelectionRange: unknown;
    let turn = 0;
    restore = mockFetch({
      "https://llm.test/chat/completions": async (req) => {
        const body = (await req.json()) as { messages: Array<{ role: string; content: string }> };
        if (turn === 0) {
          const parsedUser = JSON.parse(body.messages.at(-1)!.content);
          firstPromptSelectionRange = parsedUser.selectionRange;
        }
        for (const msg of body.messages) {
          if (msg.role === "tool" && typeof msg.content === "string") {
            const parsed = JSON.parse(msg.content);
            if (!toolPayloads.some((p) => JSON.stringify(p) === JSON.stringify(parsed))) {
              toolPayloads.push(parsed);
            }
          }
          if (msg.role === "user" && typeof msg.content === "string" && msg.content.includes("[Retrieved evidence from get_reading_notes")) {
            finalFlattenedEvidence = msg.content;
          }
        }
        turn++;
        // Up to 4 tool rounds before final synthesis on round 5
        if (turn === 1) return toolStream("get_reading_notes", { chapter: 1, start: 100, end: 180 }, "call-range");
        if (turn === 2) return toolStream("get_reading_notes", { includeHighlights: true }, "call-all-marks");
        if (turn === 3) return toolStream("get_reading_notes", { allBooks: true, tag: "#宪法", query: "国会" }, "call-shelf-notes");
        if (turn === 4) return toolStream("get_reading_notes", { bookId: bobBook.id }, "call-bob-notes");
        return sseStream(["你在第1章针对这段话写下的笔记是：“内阁--支持总统，属于行政序列；国会--众议院/参议院，属于立法序列”。"]);
      },
    }).restore;

    const response = await aliceClient.fetch("/api/ask", {
      method: "POST",
      json: {
        bookId: book1.id,
        question: "你能看到我针对这段话记录的笔记么？",
        selection: {
          text: "大约10点，国会领导人也加入了进来。",
          chapterTitle: "第一章",
          anchor: { chapter: 1, start: 100, end: 180 },
        },
        readingPosition: { chapter: 1, start: 100, chapterHref: "OEBPS/text/ch1.xhtml", chapterTitle: "第一章" },
      },
    });
    expect(response.status).toBe(200);
    const events = parseSse(await response.text());
    expect(events.some((e) => e.event === "tool" && e.data.name === "get_reading_notes")).toBe(true);
    expect(events.at(-1)).toMatchObject({ event: "done", data: { status: "done" } });

    expect(firstPromptSelectionRange).toEqual({ chapter: 1, start: 100, end: 180 });

    // 1. Exact range lookup matched written note + tags + quote
    const rangeResult = toolPayloads[0] as any;
    expect(rangeResult.scope).toBe("book");
    expect(rangeResult.notes).toHaveLength(1);
    expect(rangeResult.notes[0]).toMatchObject({
      annotationId: ann1.id,
      noteId: `n_${ann1.id}`,
      kind: "note",
      markKind: "highlight",
      hasNote: true,
      chapter: 1,
      start: 100,
      end: 180,
      quote: "大约10点，国会领导人也加入了进来。",
      note: "内阁--支持总统，属于行政序列\n国会--众议院/参议院，属于立法序列",
      tags: ["宪法", "立法"],
    });
    expect(rangeResult.summary).toEqual({ totalNotes: 1, totalHighlightsOnly: 1, noteChapters: [1] });

    // 2. includeHighlights returns highlight-only underline too, but never judou
    const marksResult = toolPayloads[1] as any;
    expect(marksResult.notes).toHaveLength(2);
    expect(marksResult.notes.some((n: any) => n.kind === "underline" && n.quote === "纯划线无笔记" && !n.hasNote)).toBe(true);
    expect(marksResult.notes.some((n: any) => n.quote === "约")).toBe(false);

    // 3. Cross-book shelf notes search returns Alice's book1 + book2 only, never Bob's
    const shelfResult = toolPayloads[2] as any;
    expect(shelfResult.scope).toBe("shelf");
    expect(shelfResult.summary).toMatchObject({ totalNotes: 2, booksWithNotes: 2 });
    expect(shelfResult.notes.map((n: any) => n.bookId)).toEqual([book1.id, book2.id]);
    expect(JSON.stringify(shelfResult)).not.toContain("Bob秘密笔记");

    // 4. Direct Bob bookId access rejected and surfaced in final synthesis evidence
    expect(finalFlattenedEvidence).toContain("Book not found on this user's shelf");

    // 5. Follow-up query with empty chapter filter returns helpful hint about existing notes in scope
    let emptyHintPayload: any;
    let followTurn = 0;
    restore();
    restore = mockFetch({
      "https://llm.test/chat/completions": async (req) => {
        const body = (await req.json()) as { messages: Array<{ role: string; content: string }> };
        followTurn++;
        if (followTurn === 1) return toolStream("get_reading_notes", { chapter: 99 }, "call-empty-hint");
        const toolMsg = body.messages.filter((m) => m.role === "tool").at(-1);
        emptyHintPayload = toolMsg ? JSON.parse(toolMsg.content) : undefined;
        return sseStream(["第99章没有匹配笔记，但本书共有 1 条笔记。"]);
      },
    }).restore;
    const followUp = await aliceClient.fetch("/api/ask", {
      method: "POST",
      json: { bookId: book1.id, question: "第99章有笔记吗？" },
    });
    expect(parseSse(await followUp.text()).at(-1)).toMatchObject({ event: "done", data: { status: "done" } });
    expect(emptyHintPayload.notes).toEqual([]);
    expect(emptyHintPayload.hint).toContain("1 written note(s)");

    // 6. Zero Vectorize/embedding cost for reading notes
    const embedUsage = await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE feature = 'retrieval_embedding' AND user_id = ?1")
      .bind(alice.id)
      .first<{ n: number }>();
    expect(embedUsage!.n).toBe(0);
  });

  it("overrides obsolete multi-turn refusals claiming notes cannot be read", async () => {
    const te = makeEnv();
    const client = new Client(te);
    const { user } = await client.login("notes-followup@example.com");
    const book = await uploadBook(client, { title: "Pacific Dispatch", ch1Topic: "cabinet", ch2Topic: "congress" });

    const scope = { userId: user.id, bookId: book.id, threadId: "default" };
    await runInDurableObject(readerAgent(te.env, scope), (instance) => {
      Object.assign((instance as unknown as { env: Env }).env, te.env);
    });

    const seen: Array<{ system: string; lastUser: Record<string, unknown>; toolNames: string[] }> = [];
    let call = 0;
    restore = mockFetch({
      "https://llm.test/chat/completions": async (req) => {
        const body = (await req.json()) as {
          messages: Array<{ role: string; content: string }>;
          tools?: Array<{ function: { name: string } }>;
        };
        seen.push({
          system: body.messages[0]?.content ?? "",
          lastUser: JSON.parse(body.messages.at(-1)!.content),
          toolNames: (body.tools ?? []).map((t) => t.function.name),
        });
        call++;
        if (call === 1) return sseStream(["看不到，我无法读取你的个人笔记。"]);
        return sseStream(["我现在可以通过 get_reading_notes 查看你的笔记。"]);
      },
    }).restore;

    const first = await client.fetch("/api/ask", {
      method: "POST",
      json: { bookId: book.id, question: "你能看到我针对这段话记录的笔记么？" },
    });
    expect(parseSse(await first.text()).at(-1)?.event).toBe("done");

    const second = await client.fetch("/api/ask", {
      method: "POST",
      json: { bookId: book.id, question: "现在可以看到了吗？" },
    });
    expect(parseSse(await second.text()).at(-1)?.event).toBe("done");

    expect(seen).toHaveLength(2);
    expect(seen[1]!.system).toContain("Current-turn reading notes access: enabled");
    expect(seen[1]!.toolNames).toContain("get_reading_notes");
    expect(seen[1]!.lastUser.currentTurnTools).toContain("get_reading_notes");
  });

  it("prioritizes written notes ahead of many earlier highlights, injects selectionNotes live, and hints on chapter-index mismatch", async () => {
    const te = makeEnv();
    const client = new Client(te);
    const { user } = await client.login("many-highlights@example.com");
    const book = await uploadBook(client, { title: "Burning Ocean Fixture", ch1Topic: "prologue", ch2Topic: "chapter1" });

    // Create 55 earlier highlight-only marks in chapters 2..4 so a page-1 limit=50 query would bury chapter-5 notes if sorted by chapter first.
    for (let i = 0; i < 55; i++) {
      await client.fetch(`/api/books/${book.id}/annotations`, {
        method: "POST",
        json: {
          kind: "highlight",
          color: "#ff9cbc",
          anchor: { chapter: i < 15 ? 2 : 4, start: i * 100, end: i * 100 + 50, quote: `Earlier highlight ${i}` },
          text: `Earlier highlight ${i}`,
        },
      });
    }

    // Add the user's note on client chapter 5 (where server outline index might be 4 for 第一章).
    const annRes = await client.fetch(`/api/books/${book.id}/annotations`, {
      method: "POST",
      json: {
        kind: "highlight",
        color: "#9be58b",
        anchor: { chapter: 5, start: 17911, end: 17957, quote: "大约10点，国会领导人也加入了进来。" },
        text: "大约10点，国会领导人也加入了进来。",
      },
    });
    const { annotation } = (await annRes.json()) as { annotation: { id: string } };
    await client.fetch(`/api/books/${book.id}/notes`, {
      method: "POST",
      json: {
        id: `n_${annotation.id}`,
        annotationId: annotation.id,
        text: "内阁--支持总统，属于行政序列\n\n国会--众议院/参议院，属于立法序列",
        anchor: { chapter: 5, start: 17911, end: 17957, rot: 0 },
      },
    });

    const scope = { userId: user.id, bookId: book.id, threadId: "default" };
    await runInDurableObject(readerAgent(te.env, scope), (instance) => {
      Object.assign((instance as unknown as { env: Env }).env, te.env);
    });

    let firstTurnUser: any;
    const seenTools: any[] = [];
    let turn = 0;
    restore = mockFetch({
      "https://llm.test/chat/completions": async (req) => {
        const body = (await req.json()) as { messages: Array<{ role: string; content: string }> };
        if (turn === 0) firstTurnUser = JSON.parse(body.messages.at(-1)!.content);
        for (const msg of body.messages) {
          if (msg.role === "tool") {
            const parsed = JSON.parse(msg.content);
            if (!seenTools.some((t) => JSON.stringify(t) === JSON.stringify(parsed))) seenTools.push(parsed);
          }
        }
        turn++;
        if (turn === 1) return toolStream("get_reading_notes", { chapter: 4, start: 17911, end: 17957 }, "wrong-outline-ch");
        if (turn === 2) return toolStream("get_reading_notes", { includeHighlights: true, limit: 50 }, "highlights-plus-notes");
        return sseStream(["你对这段话做的笔记是：内阁--支持总统，属于行政序列；国会--众议院/参议院，属于立法序列。"]);
      },
    }).restore;

    const response = await client.fetch("/api/ask", {
      method: "POST",
      json: {
        bookId: book.id,
        question: "现在能看到我针对这段话记录的笔记了吗？",
        selection: {
          text: "大约10点，国会领导人也加入了进来。",
          chapterTitle: "第一章",
          anchor: { chapter: 5, start: 17911, end: 17957 },
        },
        readingPosition: { chapter: 5, start: 17911, chapterHref: "OEBPS/Text/chapter01.xhtml", chapterTitle: "第一章" },
      },
    });
    expect(parseSse(await response.text()).at(-1)).toMatchObject({ event: "done", data: { status: "done" } });

    // Live selectionNotes immediately carries the matching inline note even before tool calls
    expect(firstTurnUser.selectionNotes).toHaveLength(1);
    expect(firstTurnUser.selectionNotes[0]).toMatchObject({
      hasNote: true,
      chapter: 5,
      start: 17911,
      end: 17957,
      note: "内阁--支持总统，属于行政序列\n\n国会--众议院/参议院，属于立法序列",
    });

    // When chapter=4 (server outline mismatch) was passed with 17911-17957, hint reveals client chapter [5]
    expect(seenTools[0].matchedCount).toBe(0);
    expect(seenTools[0].summary.noteChapters).toEqual([5]);
    expect(seenTools[0].hint).toContain("client chapter(s) [5]");

    // Even when includeHighlights: true + limit: 50 with 55 earlier highlights, the written note leads at index 0
    expect(seenTools[1].notes[0]).toMatchObject({
      hasNote: true,
      chapter: 5,
      start: 17911,
      note: "内阁--支持总统，属于行政序列\n\n国会--众议院/参议院，属于立法序列",
    });
  });
});
