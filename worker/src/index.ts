import { slides } from './routes/slides';
import { handleSlidesMessage, type SlidesMessage } from './slides/jobs';
import { handlePodcastMessage, type PodcastEnv, type PodcastMessage } from './podcast/jobs';
import { handleBookListMessage, type BookListMessage } from './booklist/jobs';
import { booklists } from './routes/booklists';
import { handlePdfOcrMessage, type PdfOcrMessage } from './ocr/jobs';
import { handleDoubanMessage, type DoubanMessage } from './douban/jobs';
import { ocr, ocrSource } from './routes/ocr';
import { requestLocale, translate } from '../../shared/i18n';
import { meterAccountRequest } from './lib/costMeter';
import { readReplication } from './lib/readReplication';
import { costs } from './routes/costs';
import { billing, billingWebhook } from './routes/billing';
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { type AppEnv, originCheck } from "./auth";
import { HttpError } from "./lib/util";
import { databaseUnavailable } from "./lib/databaseErrors";
import { PAGES } from "./pages";
import { indexQueueHandler, type IndexMessage } from "./pipeline";
import { ask } from "./routes/ask";
import { auth } from "./routes/auth";
import { books } from "./routes/books";
import { marks } from "./routes/marks";
import { readingStats } from "./routes/readingStats";
import { mindmaps } from './routes/mindmaps';
import { atlas } from "./routes/atlas";
import { sharedPodcast } from "./routes/sharedPodcast";
import { siteEntry } from './publicSite';

export { ReaderAgent } from "./agent/ReaderAgent";

export const app = new Hono<AppEnv>();

for (const path of ['/', '/index.html', '/shelf', '/shelf/', '/book/*', '/s/*']) {
  app.get(path, c => siteEntry(c.req.raw, c.env.ASSETS));
}
// Build artifacts are fetched internally through ASSETS, never canonical public URLs.
app.get('/_landing/*', c => c.text('Not found', 404, { 'x-robots-tag': 'noindex' }));

for (const path of Object.keys(PAGES).flatMap((p) => [p, `${p}/`])) {
  app.get(path, (c) =>
    c.html(PAGES[path.replace(/\/$/, "")]!(c.env, requestLocale(c.req.raw)), 200, {
      "cache-control": "private, no-store",
      "content-language": requestLocale(c.req.raw),
      "vary": "Cookie, Accept-Language",
      "set-cookie": `ir_locale=${requestLocale(c.req.raw)}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`,
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
    }),
  );
}

// Stripe webhooks come from Stripe servers without browser Origin or session cookies;
// authenticity is enforced via HMAC-SHA256 Stripe-Signature inside the handler.
app.use("/api/billing/webhook", async (c, next) => {
  await next();
  if (!c.res.headers.has("cache-control")) c.res.headers.set("cache-control", "no-store");
  c.res.headers.set("x-robots-tag", "noindex, nofollow");
  c.res.headers.set("x-content-type-options", "nosniff");
});
app.route("/api/billing/webhook", billingWebhook);

// Short-lived HMAC-signed PDF source route for cloud OCR providers (no browser session cookies).
app.use("/api/ocr-source/*", async (c, next) => {
  await next();
  if (!c.res.headers.has("cache-control")) c.res.headers.set("cache-control", "no-store");
  c.res.headers.set("x-robots-tag", "noindex, nofollow");
  c.res.headers.set("x-content-type-options", "nosniff");
});
app.route("/api/ocr-source", ocrSource);

// Revocable public chapter-podcast share endpoints (no session cookies, zero access to other book content).
app.use("/api/shared/*", async (c, next) => {
  await next();
  c.res.headers.set("cache-control", "private, no-store");
  c.res.headers.set("x-robots-tag", "noindex, nofollow");
  c.res.headers.set("x-content-type-options", "nosniff");
  c.res.headers.set("referrer-policy", "no-referrer");
});
app.route("/api/shared/podcast", sharedPodcast);

app.use("/api/*", originCheck);
app.use("/api/*", async (c, next) => {
  await next();
  if (!c.res.headers.has("cache-control")) c.res.headers.set("cache-control", "no-store");
  c.res.headers.set("x-robots-tag", "noindex, nofollow");
  c.res.headers.set("x-content-type-options", "nosniff");
});

app.get("/api/health", (c) => c.json({ ok: true, name: c.env.APP_NAME, time: Date.now() }));
app.use("/api/*", readReplication);
app.use("/api/*", meterAccountRequest);
app.route("/api/costs", costs);
app.route("/api/billing", billing);
app.route("/api/auth", auth);
app.route("/api/books", books);
app.route("/api/books", booklists);
app.route("/api/books", marks);
app.route("/api/books", atlas);
app.route("/api/books", mindmaps);
app.route("/api/books", slides);
app.route("/api/books", ocr);
app.route("/api/reading-stats", readingStats);
app.route("/api/ask", ask);

app.all("/api/*", (c) => c.json({ error: { code: "not_found", message: translate("No such endpoint", requestLocale(c.req.raw)) } }, 404));

app.onError((err, c) => {
  if (err instanceof HttpError) {
    const headers: Record<string, string> = {};
    if (err.status === 429 && typeof err.extra?.retryAfter === "number") headers["retry-after"] = String(err.extra.retryAfter);
    return c.json({ error: { code: err.code, message: translate(err.message, requestLocale(c.req.raw)), ...err.extra } }, err.status as 400, headers);
  }
  if (err instanceof HTTPException) {
    const code = err.status === 413 ? "too_large" : "invalid_request";
    return c.json({ error: { code, message: translate(err.message || "Request rejected", requestLocale(c.req.raw)) } }, err.status);
  }
  console.error(JSON.stringify({ message: "unhandled error", path: c.req.path, error: err instanceof Error ? err.stack : String(err) }));
  if (databaseUnavailable(err)) {
    return c.json({ error: { code: "database_unavailable", message: translate("Account storage is temporarily unavailable. Please try again shortly.", requestLocale(c.req.raw)) } }, 503, { "retry-after": "30", "cache-control": "no-store" });
  }
  return c.json({ error: { code: "internal_error", message: translate("Internal server error", requestLocale(c.req.raw)) } }, 500);
});

export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch<IndexMessage | BookListMessage | SlidesMessage | PodcastMessage | PdfOcrMessage | DoubanMessage>, env: Env) {
    for (const message of batch.messages) {
      if (message.body.type === 'podcast') {
        try { await handlePodcastMessage(env as PodcastEnv, message.body); message.ack(); }
        catch (err) {
          console.error(JSON.stringify({ message: 'podcast queue error', attempt: message.attempts, bookId: message.body.bookId, error: err instanceof Error ? err.message : String(err) }));
          if (message.attempts >= 3) message.ack();
          else message.retry({ delaySeconds: Math.min(60, 2 ** message.attempts * 10) });
        }
      } else if (message.body.type === 'douban') {
        try { await handleDoubanMessage(env, message.body); message.ack(); }
        catch (err) {
          console.error(JSON.stringify({ message: 'douban queue error', attempt: message.attempts, bookId: message.body.bookId, error: err instanceof Error ? err.message : String(err) }));
          if (message.attempts >= 3) message.ack();
          else message.retry({ delaySeconds: Math.min(60, 2 ** message.attempts * 5) });
        }
      } else if (message.body.type === 'pdf_ocr') {
        try { await handlePdfOcrMessage(env, message.body); message.ack(); }
        catch { message.retry({ delaySeconds: 30 }); }
      } else if (message.body.type === 'slides') {
        try { await handleSlidesMessage(env, message.body); message.ack(); }
        catch { message.retry({ delaySeconds: 30 }); }
      } else if (message.body.type === 'booklist') {
        try { await handleBookListMessage(env, message.body); message.ack(); }
        catch { message.retry({ delaySeconds: 30 }); }
      } else {
        // Keep book-list failures separate: they must never mark the original book as failed.
        await indexQueueHandler({ ...batch, messages: [message as Message<IndexMessage>] }, env);
      }
    }
  },
} satisfies ExportedHandler<Env, IndexMessage | BookListMessage | SlidesMessage | PodcastMessage | PdfOcrMessage | DoubanMessage>;
