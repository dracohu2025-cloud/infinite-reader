import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { Client, buildPdf, makeEnv, resetDb } from "./helpers";
import { mindmapSourceFromCanonical } from "../src/mindmap/source";
import { slidesSourceFromCanonical } from "../src/slides/source";
import type { CanonicalDocV1 } from "../../shared/canonicalDoc";

beforeEach(resetDb);

async function uploadPdf(c: Client, bytes: Uint8Array, name = "paper.pdf") {
  const form = new FormData();
  form.set("file", new File([bytes], name, { type: "application/pdf" }));
  return c.fetch("/api/books", { method: "POST", body: form });
}

describe("PDF upload, parsing, indexing, cover, and AI source pipeline", () => {
  it("uploads a digital-good PDF, classifies it, extracts canonical doc, indexes RAG chunks, and serves range + doc + cover", async () => {
    const te = makeEnv();
    const c = new Client(te);
    await c.login();

    const pdfBytes = buildPdf({
      title: "Maritime Trade",
      author: "Lin Historian",
    });
    const res = await uploadPdf(c, pdfBytes, "maritime.pdf");
    expect(res.status).toBe(202);
    const { book } = (await res.json()) as any;
    expect(book.format).toBe("pdf");
    expect(book.defaultView).toBe("original");

    const status = (await (await c.fetch(`/api/books/${book.id}/status`)).json()) as any;
    expect(status.status).toBe("ready");
    expect(status.chunkCount).toBeGreaterThan(0);
    expect(status.indexedChunks).toBe(status.chunkCount);
    expect(te.vectorize.store.size).toBe(status.chunkCount);

    const detail = ((await (await c.fetch(`/api/books/${book.id}`)).json()) as any).book;
    expect(detail.format).toBe("pdf");
    expect(detail.title).toBe("Maritime Trade");
    expect(detail.author).toBe("Lin Historian");
    expect(detail.pageCount).toBe(2);
    expect(detail.pdfProfile).toBe("digital_good");
    expect(detail.hasTextDoc).toBe(true);
    expect(detail.hasOcrDoc).toBe(false);

    // Original file downloads with application/pdf and Range support
    const fileRes = await c.fetch(`/api/books/${book.id}/file`, { headers: { range: "bytes=0-7" } });
    expect(fileRes.status).toBe(206);
    expect(fileRes.headers.get("content-type")).toBe("application/pdf");
    expect(new TextDecoder().decode(await fileRes.arrayBuffer())).toBe("%PDF-1.4");

    // Canonical structured doc is served from /doc and works with mindmap + slides sources
    const docRes = await c.fetch(`/api/books/${book.id}/doc`);
    expect(docRes.status).toBe(200);
    const doc = (await docRes.json()) as CanonicalDocV1;
    expect(doc.schemaVersion).toBe(1);
    expect(doc.source).toBe("pdf_text");
    expect(doc.chapters.length).toBeGreaterThan(0);

    const targetHref = doc.toc[0]!.href;
    const mm = mindmapSourceFromCanonical(doc, targetHref);
    expect(mm.text).toContain("monsoon winds");
    const sl = slidesSourceFromCanonical(doc, targetHref);
    expect(sl.parts.length).toBeGreaterThan(0);

    // Client-rendered JPEG cover upload works for PDFs and rejects invalid bytes
    const badCover = await c.fetch(`/api/books/${book.id}/cover`, {
      method: "PUT",
      body: new TextEncoder().encode("not-an-image-at-all"),
    });
    expect(badCover.status).toBe(415);

    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]);
    const okCover = await c.fetch(`/api/books/${book.id}/cover`, {
      method: "PUT",
      body: fakeJpeg,
      headers: { "content-type": "image/jpeg" },
    });
    expect(okCover.status).toBe(200);
    const gotCover = await c.fetch(`/api/books/${book.id}/cover`);
    expect(gotCover.status).toBe(200);
    expect(gotCover.headers.get("content-type")).toBe("image/jpeg");

    // Deleting the PDF book removes original file, cover, canonical doc, chunks, and vectors
    const del = await c.fetch(`/api/books/${book.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(te.vectorize.store.size).toBe(0);
    expect((await env.BOOKS.list()).objects).toHaveLength(0);
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM chunks").first<{ n: number }>())!.n).toBe(0);
  });

  it("classifies a textless scanned PDF as scanned_image and marks it ready (not failed) for immediate original viewing", async () => {
    const te = makeEnv();
    const c = new Client(te);
    await c.login();

    const scanned = buildPdf({
      title: "Scanned Archive",
      r2l: true,
      pages: [
        { width: 600, height: 860, lines: [] },
        { width: 600, height: 860, lines: [] },
        { width: 600, height: 860, lines: [] },
      ],
    });
    const res = await uploadPdf(c, scanned, "archive.pdf");
    expect(res.status).toBe(202);
    const { book } = (await res.json()) as any;

    const detail = ((await (await c.fetch(`/api/books/${book.id}`)).json()) as any).book;
    expect(detail.status).toBe("ready");
    expect(detail.pdfProfile).toBe("scanned_image");
    expect(detail.pdfMeta.readingDirection).toBe("rtl");
    expect(detail.pageCount).toBe(3);
    expect(detail.chunkCount).toBe(0);
    expect(detail.hasTextDoc).toBe(false);
  });
});
