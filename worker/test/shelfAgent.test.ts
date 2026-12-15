import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { retrieveShelfChunks } from "../src/rag";
import { readerAgent } from "../src/agent/protocol";
import { buildEpub, Client, makeEnv, mockFetch, parseSse, resetDb, sseStream, toolStream } from "./helpers";

beforeEach(resetDb);
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
  vi.restoreAllMocks();
});

async function uploadBook(client: Client, opts: { title: string; author?: string; ch1Topic: string; ch2Topic: string }) {
  const form = new FormData();
  form.set("file", new File([buildEpub(opts)], `${opts.title}.epub`));
  const res = await client.fetch("/api/books", { method: "POST", body: form });
  expect(res.status).toBe(202);
  const { book } = (await res.json()) as { book: { id: string; title: string } };
  return book;
}

describe("user-scoped shelf vector indexing and cross-book agent tools", () => {
  it("dual-writes vectors to SHELF_VECTORIZE with userId namespace and bookId metadata, and dual-deletes on book removal", async () => {
    const te = makeEnv();
    const client = new Client(te);
    const { user } = await client.login("alice@example.com");

    const book = await uploadBook(client, { title: "Ocean Life", ch1Topic: "whales", ch2Topic: "corals" });

    const dbBook = await env.DB.prepare("SELECT chunk_count, indexed_chunks, shelf_indexed_chunks FROM books WHERE id = ?1")
      .bind(book.id)
      .first<{ chunk_count: number; indexed_chunks: number; shelf_indexed_chunks: number }>();
    expect(dbBook!.chunk_count).toBeGreaterThan(0);
    expect(dbBook!.indexed_chunks).toBe(dbBook!.chunk_count);
    expect(dbBook!.shelf_indexed_chunks).toBe(dbBook!.chunk_count);

    // Legacy per-book index uses bookId namespace; shelf index uses userId namespace + bookId metadata.
    const legacyVectors = [...te.vectorize.store.values()];
    const shelfVectors = [...te.shelfVectorize.store.values()];
    expect(legacyVectors.length).toBe(dbBook!.chunk_count);
    expect(shelfVectors.length).toBe(dbBook!.chunk_count);
    expect(legacyVectors.every((v) => v.namespace === book.id)).toBe(true);
    expect(shelfVectors.every((v) => v.namespace === user.id && v.metadata?.bookId === book.id)).toBe(true);

    const del = await client.fetch(`/api/books/${book.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(te.vectorize.store.size).toBe(0);
    expect(te.shelfVectorize.store.size).toBe(0);
  });

  it("lazily backfills legacy books into SHELF_VECTORIZE via getByIds with zero AI embedding calls", async () => {
    const te = makeEnv();
    const client = new Client(te);
    const { user } = await client.login("legacy@example.com");

    const book = await uploadBook(client, { title: "Legacy History", ch1Topic: "dynasty", ch2Topic: "treaty" });
    // Simulate a pre-migration book that exists only in legacy VECTORIZE.
    te.shelfVectorize.store.clear();
    await env.DB.prepare("UPDATE chunks SET shelf_embedded = 0 WHERE book_id = ?1").bind(book.id).run();
    await env.DB.prepare("UPDATE books SET shelf_indexed_chunks = 0, shelf_sync_attempted_at = NULL WHERE id = ?1").bind(book.id).run();

    const aiSpy = vi.spyOn(te.env.AI, "run");
    const listRes = await client.fetch("/api/books");
    expect(listRes.status).toBe(200);

    // Zero BGE-M3 calls: vectors were copied straight from VECTORIZE.getByIds.
    expect(aiSpy).not.toHaveBeenCalled();
    const syncedBook = await env.DB.prepare("SELECT indexed_chunks, shelf_indexed_chunks FROM books WHERE id = ?1")
      .bind(book.id)
      .first<{ indexed_chunks: number; shelf_indexed_chunks: number }>();
    expect(syncedBook!.shelf_indexed_chunks).toBe(syncedBook!.indexed_chunks);
    expect(te.shelfVectorize.store.size).toBe(syncedBook!.indexed_chunks);
    expect([...te.shelfVectorize.store.values()].every((v) => v.namespace === user.id && v.metadata?.bookId === book.id)).toBe(true);
  });

  it("isolates shelf search strictly per user, uses one SHELF_VECTORIZE query when synced, and falls back seamlessly for unsynced books", async () => {
    const te = makeEnv();
    const aliceClient = new Client(te);
    const bobClient = new Client(te);
    const { user: alice } = await aliceClient.login("alice@example.com");
    const { user: bob } = await bobClient.login("bob@example.com");

    const book1 = await uploadBook(aliceClient, { title: "Monetary Order", ch1Topic: "brettonwoods", ch2Topic: "tariffs" });
    const book2 = await uploadBook(aliceClient, { title: "Peninsula War", ch1Topic: "inchon", ch2Topic: "armistice" });
    const bobBook = await uploadBook(bobClient, { title: "Bob Secret", ch1Topic: "brettonwoods", ch2Topic: "classified" });

    // 1. Fully synced whole-shelf query executes exactly ONE SHELF_VECTORIZE query under Alice's namespace.
    te.shelfVectorize.queries.length = 0;
    te.vectorize.queries.length = 0;
    const syncedRes = await retrieveShelfChunks(
      te.env,
      alice.id,
      "brettonwoods",
      { operationId: "op-1", userId: alice.id, bookId: book2.id },
      { topK: 6 },
    );
    expect(te.shelfVectorize.queries).toHaveLength(1);
    expect(te.shelfVectorize.queries[0]).toMatchObject({ namespace: alice.id, filter: undefined });
    expect(te.vectorize.queries).toHaveLength(0);
    expect(syncedRes.needsSync).toBe(false);
    expect(syncedRes.searchedBooks).toBe(2);
    expect(syncedRes.chunks.length).toBeGreaterThan(0);
    expect(syncedRes.chunks.every((c) => c.bookId === book1.id || c.bookId === book2.id)).toBe(true);
    expect(syncedRes.chunks.some((c) => c.bookId === bobBook.id)).toBe(false);

    // 2. Injecting Bob's bookId in bookIds filter never returns Bob's book.
    const crossTenant = await retrieveShelfChunks(
      te.env,
      alice.id,
      "classified",
      { operationId: "op-2", userId: alice.id, bookId: book1.id },
      { bookIds: [bobBook.id] },
    );
    expect(crossTenant.chunks).toEqual([]);
    expect(crossTenant.searchedBooks).toBe(0);

    // 3. excludeBookId filters out current book via $ne metadata filter.
    te.shelfVectorize.queries.length = 0;
    const excluded = await retrieveShelfChunks(
      te.env,
      alice.id,
      "inchon",
      { operationId: "op-3", userId: alice.id, bookId: book1.id },
      { excludeBookId: book1.id },
    );
    expect(te.shelfVectorize.queries).toHaveLength(1);
    expect(te.shelfVectorize.queries[0]?.filter).toEqual({ bookId: { $ne: book1.id } });
    expect(excluded.chunks.every((c) => c.bookId === book2.id)).toBe(true);

    // 4. Unsynced book seamlessly merges via legacy VECTORIZE fallback without missing matches.
    for (const [id, v] of te.shelfVectorize.store.entries()) {
      if (v.metadata?.bookId === book2.id) te.shelfVectorize.store.delete(id);
    }
    await env.DB.prepare("UPDATE chunks SET shelf_embedded = 0 WHERE book_id = ?1").bind(book2.id).run();
    await env.DB.prepare("UPDATE books SET shelf_indexed_chunks = 0 WHERE id = ?1").bind(book2.id).run();

    const mixed = await retrieveShelfChunks(
      te.env,
      alice.id,
      "inchon",
      { operationId: "op-4", userId: alice.id, bookId: book1.id },
    );
    expect(mixed.needsSync).toBe(true);
    expect(mixed.chunks.some((c) => c.bookId === book2.id && c.text.includes("inchon"))).toBe(true);
    expect(mixed.chunks.some((c) => c.bookId === bobBook.id)).toBe(false);

    // Bob can search his own shelf normally.
    const bobRes = await retrieveShelfChunks(te.env, bob.id, "classified", { operationId: "op-5", userId: bob.id, bookId: bobBook.id });
    expect(bobRes.chunks.some((c) => c.bookId === bobBook.id)).toBe(true);
  });

  it("lets ReaderAgent browse and search the user's shelf, cite other books with bookId/bookTitle, and block cross-tenant access", async () => {
    const te = makeEnv();
    const aliceClient = new Client(te);
    const bobClient = new Client(te);
    const { user: alice } = await aliceClient.login("alice@example.com");
    await bobClient.login("bob@example.com");

    const book1 = await uploadBook(aliceClient, { title: "Marine Biology", author: "Dr. Sea", ch1Topic: "whales", ch2Topic: "tides" });
    const book2 = await uploadBook(aliceClient, { title: "Economic History", author: "Prof. Gold", ch1Topic: "brettonwoods", ch2Topic: "inflation" });
    const bobBook = await uploadBook(bobClient, { title: "Bob Private Diary", author: "Bob", ch1Topic: "secretvault", ch2Topic: "privatekey" });

    const scope = { userId: alice.id, bookId: book1.id, threadId: "default" };
    await runInDurableObject(readerAgent(te.env, scope), (instance) => {
      Object.assign((instance as unknown as { env: Env }).env, te.env);
    });

    const toolResultsSeen: Array<{ tool: string; content: string }> = [];
    let finalFlattenedEvidence = "";
    let turn = 0;
    restore = mockFetch({
      "https://llm.test/chat/completions": async (req) => {
        const body = (await req.json()) as { messages: Array<{ role: string; content?: unknown }> };
        for (const msg of body.messages) {
          if (msg.role === "tool" && typeof msg.content === "string") {
            if (!toolResultsSeen.some((t) => t.content === msg.content)) {
              toolResultsSeen.push({ tool: `turn-${turn}`, content: msg.content });
            }
          }
          if (msg.role === "user" && typeof msg.content === "string" && msg.content.includes("[Retrieved evidence from read_book_passage]")) {
            finalFlattenedEvidence = msg.content;
          }
        }
        turn++;
        if (turn === 1) return toolStream("list_shelf_books", {}, "call-list");
        if (turn === 2) return toolStream("search_shelf", { query: "brettonwoods", topK: 4 }, "call-shelf");
        if (turn === 3) return toolStream("get_book_outline", { bookId: bobBook.id }, "call-bob");
        if (turn === 4) return toolStream("read_book_passage", { bookId: book2.id, chapter: 1, start: 0 }, "call-read2");
        return sseStream(["According to 《Economic History》 [1] and its second chapter [2], monetary policy shifted."]);
      },
    }).restore;

    const response = await aliceClient.fetch("/api/ask", {
      method: "POST",
      json: { bookId: book1.id, question: "Which book on my shelf discusses Bretton Woods?" },
    });
    expect(response.status).toBe(200);
    const events = parseSse(await response.text());
    expect(events.at(-1)?.event).toBe("done");

    // Tool 1: list_shelf_books returned ONLY Alice's 2 books, never Bob's.
    const listPayload = JSON.parse(toolResultsSeen[0]!.content);
    expect(listPayload.totalShelfBooks).toBe(2);
    expect(listPayload.books.map((b: { bookId: string }) => b.bookId).sort()).toEqual([book1.id, book2.id].sort());
    expect(listPayload.books.some((b: { bookId: string }) => b.bookId === bobBook.id)).toBe(false);

    // Tool 2: search_shelf returned passages from book2 with bookId & bookTitle.
    const shelfPayload = JSON.parse(toolResultsSeen[1]!.content);
    expect(shelfPayload.searchedBooks).toBe(2);
    expect(shelfPayload.passages[0]).toMatchObject({ bookId: book2.id, bookTitle: "Economic History" });

    // Tool 3: cross-tenant get_book_outline on Bob's book was rejected.
    const bobPayload = JSON.parse(toolResultsSeen[2]!.content);
    expect(bobPayload.error).toContain("Book not found on this user's shelf");

    // Tool 4: read_book_passage on Alice's book2 succeeded and was passed into final synthesis evidence.
    expect(finalFlattenedEvidence).toContain(book2.id);
    expect(finalFlattenedEvidence).toContain("Economic History");
    expect(finalFlattenedEvidence).toContain("inflation");

    // Final citations in SSE meta and D1 chat_messages carry bookId & bookTitle.
    const finalMeta = events.filter((e) => e.event === "meta").at(-1)?.data;
    expect(finalMeta.citations.length).toBeGreaterThanOrEqual(2);
    expect(finalMeta.citations[0]).toMatchObject({ n: 1, bookId: book2.id, bookTitle: "Economic History" });

    const saved = await env.DB.prepare("SELECT citations FROM chat_messages WHERE book_id = ?1 AND role = 'assistant' ORDER BY created_at DESC LIMIT 1")
      .bind(book1.id)
      .first<{ citations: string }>();
    const savedCitations = JSON.parse(saved!.citations);
    expect(savedCitations[0]).toMatchObject({ n: 1, bookId: book2.id, bookTitle: "Economic History" });

    // Retrieval embedding usage was metered cleanly.
    const embedUsage = await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_usage WHERE feature = 'retrieval_embedding' AND user_id = ?1 AND status = 'succeeded'")
      .bind(alice.id)
      .first<{ n: number }>();
    expect(embedUsage!.n).toBe(1);
  });

  it("overrides stale shelf refusals in existing multi-turn conversations with live tool policy and currentTurnTools", async () => {
    const te = makeEnv();
    const client = new Client(te);
    const { user } = await client.login("follow-up@example.com");
    const book = await uploadBook(client, { title: "Pacific War", ch1Topic: "midway", ch2Topic: "carriers" });

    const scope = { userId: user.id, bookId: book.id, threadId: "default" };
    await runInDurableObject(readerAgent(te.env, scope), (instance) => {
      Object.assign((instance as unknown as { env: Env }).env, te.env);
    });

    const seenRequests: Array<{ system: string; lastUser: Record<string, unknown>; toolNames: string[] }> = [];
    let callNum = 0;
    restore = mockFetch({
      "https://llm.test/chat/completions": async (req) => {
        const body = (await req.json()) as {
          messages: Array<{ role: string; content: string }>;
          tools?: Array<{ function: { name: string } }>;
        };
        seenRequests.push({
          system: body.messages[0]?.content ?? "",
          lastUser: JSON.parse(body.messages.at(-1)!.content),
          toolNames: (body.tools ?? []).map((t) => t.function.name),
        });
        callNum++;
        if (callNum === 1) return sseStream(["看不到，我没有你的书架清单。"]);
        return sseStream(["我现在可以通过 list_shelf_books 查看你的书架。"]);
      },
    }).restore;

    const first = await client.fetch("/api/ask", {
      method: "POST",
      json: { bookId: book.id, question: "你能看到我书架里其他书吗？" },
    });
    expect(parseSse(await first.text()).at(-1)?.event).toBe("done");

    const second = await client.fetch("/api/ask", {
      method: "POST",
      json: { bookId: book.id, question: "我更新了后端，现在能读到我书架里的书了吗？" },
    });
    expect(parseSse(await second.text()).at(-1)?.event).toBe("done");

    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[0]!.lastUser.currentTurnTools).toBeUndefined();
    expect(seenRequests[1]!.system).toContain("Current-turn shelf access: enabled");
    expect(seenRequests[1]!.system).toContain("are obsolete");
    expect(seenRequests[1]!.toolNames).toEqual(["list_shelf_books", "search_shelf", "get_reading_notes", "get_book_outline", "search_book", "read_book_passage"]);
    expect(seenRequests[1]!.lastUser.currentTurnTools).toEqual(["list_shelf_books", "search_shelf", "get_reading_notes", "get_book_outline", "search_book", "read_book_passage"]);
  });
});
