/**
 * `/v1/news/unsubscribe` (slice S6, AC-12): the link at the foot of every announcement email. NO LOGIN: the signed link is the whole credential
 * and all it can do is switch ONE person's email product news off (announcements.ts `unsubscribeToken`).
 *
 * GET shows a page with one button; POST does it. A GET that acted would be triggered by every mail scanner that opens links, and would opt
 * people out who never asked. A mail client's own one-click button (RFC 8058) POSTs the same link, with a form body this route ignores.
 * Every refusal is the same 404, so the route says nothing about which part of a link was wrong. It sits OUTSIDE the owner plugin: it must
 * answer on the organizer portal's host, where the mail's link points, and it serves no owner data.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { setConsent, userExists, verifyUnsubscribeToken } from "./announcements.js";
import { structuredLog } from "./redaction.js";

const PAGE = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kinerary</title><style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}button{font-size:1rem;padding:.6rem 1.2rem}</style></head><body>${body}</body></html>`;
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
} as const;

export function registerNewsUnsubscribeRoutes(app: FastifyInstance, deps: { db: pg.Pool; secret: string; log?: (line: string) => void }): void {
  const log = deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  app.register(async (scope) => {
    // A mail client's one-click POST (and a browser form) send a urlencoded body; this route reads the link only, so the body is dropped.
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 2048 }, (_request, _body, done) => done(null, {}));
    const notFound = (reply: FastifyReply) => reply.code(404).header("cache-control", "no-store").send({ error: "NOT_FOUND" });
    const linkOf = (request: FastifyRequest) => verifyUnsubscribeToken(deps.secret, (request.query as { t?: unknown } | undefined)?.t);

    scope.get("/v1/news/unsubscribe", async (request, reply) => {
      const link = linkOf(request);
      if (!link) return notFound(reply);
      const t = encodeURIComponent(String((request.query as { t?: unknown }).t));
      return reply.headers(HEADERS).send(PAGE(
        `<h1>Unsubscribe</h1><p>Stop product news emails from Kinerary?</p><p dir="rtl">להפסיק לקבל מ-Kinerary מיילים על חידושים?</p>` +
        `<form method="post" action="/v1/news/unsubscribe?t=${t}"><button type="submit">Unsubscribe / הסרה</button></form>`));
    });

    scope.post("/v1/news/unsubscribe", async (request, reply) => {
      const link = linkOf(request);
      if (!link || !(await userExists(deps.db, link.userId))) return notFound(reply);
      await setConsent(deps.db, link.userId, "email", "out", "unsubscribe_link");
      log(structuredLog("info", "news.unsubscribed", { channel: "email" }));
      return reply.headers(HEADERS).send(PAGE(`<h1>Done</h1><p>You will not get product news emails any more.</p><p dir="rtl">בוצע. לא תקבלו עוד מיילים על חידושים.</p>`));
    });
  });
}
