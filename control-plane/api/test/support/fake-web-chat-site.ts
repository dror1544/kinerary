/**
 * An in-process stand-in for a trip site's chat room as the relay reaches it THROUGH THE RUNTIME GATEWAY: the six
 * `/internal/t/<trip>/chat/*` routes (docs/specs/sprint-9/x-web-group-chat.md, S5; `server/trip-chat.js` `registerInternalRoutes` behind
 * `control-plane/runtime-gateway/server.js` `tripChatRoute`). It keeps the contract the relay depends on and nothing more:
 *
 *   - no key, a wrong key, an unknown trip: refused with no body (401 / 403)
 *   - `feature_off` (409) when the room's switch is off; an unknown route is a bodiless 404 (the gateway's own)
 *   - `pending` serves MEMBER rows after the cursor in seq order (addressed or not, whatever their state), holds up to `wait` seconds
 *     for a new row, and answers rows older than ten minutes as `expired` (the site's sweep)
 *   - `ack` moves an addressed pending row to delivered (or reports its state), `state` makes only the moves the site allows (D11: and
 *     `local -> delivered` for an UNADDRESSED row, which is how the relay says it forwarded a judged or named switch-off message;
 *     `predatesPromotion` makes the site refuse that one move, as a release from before it does)
 *   - `messages` is idempotent on `request_id`, marks the replied-to delivered row answered; `PATCH messages/<seq>` edits companion rows only
 *   - `typing` takes 0..10
 *   - `status` takes {key: "checking", seconds 1..180} or {key: null}; `noStatusRoute` makes it a bodiless 404 (a site from before it)
 *   - S7: a row may carry `attachments` (descriptors, in `pending`) whose bytes are in `files`; `GET chat/media/<id>` serves a file of an
 *     ADDRESSED, still-PENDING member row and 404s anything else (as the site does); `ack` records the `read_attachments` it was told
 *   - S11: a row may carry a `location`, served by `pending` for an addressed pending row only
 *   - Bot behavior (2026-12-06): `botBehavior` is what every `pending` page says the room's setting is, as the site serves it (already
 *     resolved); left `undefined` it is omitted, as a site from before the setting does
 *
 *   - S4b: a private row's files are described by `pending` for its addressed, pending row only, and `media` serves them on the room's terms plus the
 *     site's own (the switch on, the conversation with the companion)
 *   - S3 (private conversations): a row may belong to a conversation (`conversation`), served by `pending` as the site serves it - under `sender`,
 *     never `author`, with `conversation_id`, the people's display names and `with_bot: true` (files: see S4b above) - and a `messages` reply carrying `conversation_id` is
 *     bound to its turn's conversation exactly as the site binds it (409 `conversation_refused`, nothing written), as is an edit. `oldGateway`
 *     makes the runtime gateway refuse the new field (400 `INVALID_REQUEST`), as the one in production does until its allow-list names it.
 *
 * Every request is recorded (method, path, parsed body), so a test can say what the relay asked and what it did not.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface SiteRow {
  seq: number;
  author_kind: "member" | "companion";
  author: string | null;
  display_name: string;
  text: string;
  addressed: 0 | 1;
  relay_state: "pending" | "delivered" | "answered" | "unanswered" | "expired" | "local";
  created_at: string;
  request_id?: string;
  reply_to?: number | null;
  attachments?: Array<{ id: string; filename: string; mime: string; size: number }>;
  location?: { lat: number; lng: number; accuracy_m: number; taken_at: string };
  /** The ids the relay named in this row's ack. */
  read?: string[];
  /** S3: the private conversation this row is in (a member's row: with its people's display names; a companion's row: its id). Absent: the room's. */
  conversation?: { id: number; parties: string[]; withBot?: boolean };
  conversation_id?: number | null;
  /** What the site's pending page serves as `reply_to` for a swipe reply: any value, so a test can send a malformed one. Absent: none. */
  quote?: unknown;
}

export interface RecordedRequest { method: string; path: string; query: string; body: Record<string, unknown> | null; status: number }

/** A file the fake site holds: its bytes and the type it would have sniffed. */
export interface SiteFile { bytes: Buffer; mime: string }

const EXPIRES_MS = 10 * 60_000;

export class FakeWebChatSite {
  readonly rows: SiteRow[] = [];
  readonly requests: RecordedRequest[] = [];
  readonly trips = new Set<string>();
  featureOn = true;
  typingSeconds: number | null = null;
  /** The room's status line as the site would hold it (null: none). */
  status: { key: string; seconds: number } | null = null;
  /** Every status set or clear in order: a key, or null for a clear. */
  readonly statusLog: Array<string | null> = [];
  /** The room's "Bot behavior" as the site's pending page says it; undefined: the field is absent (a site from before it). Any string may be set. */
  botBehavior: string | null | undefined = undefined;
  /** The site predates the status line: the route is a bodiless 404, as an older release's is. */
  noStatusRoute = false;
  /** Make the next pending answers misbehave (cut short, not JSON, 5xx), to see what the relay does with a bad site. */
  pendingMisbehaviour: null | "truncated" | "not_json" | "server_error" | "no_routes" = null;
  /** Make `ack` answer `expired` for these seqs (the site's own sweep won the race). */
  ackAnswersExpired = new Set<number>();
  /** Attachment bytes by id (S7). */
  readonly files = new Map<string, SiteFile>();
  /** Ids the media route fails for (a 502), to see the relay's handling of a file it cannot fetch. */
  readonly mediaFails = new Set<string>();
  /** The site predates S7: its ack refuses a field it does not know (400), as the real one did before this slice. */
  oldAck = false;
  /** The site predates D11's promotion: `state` refuses `local -> delivered` (409 `transition_not_allowed`), as the real route did before it. */
  predatesPromotion = false;
  /** A misbehaving site that serves a location on rows it should not (the relay must not use it). */
  serveLocationAlways = false;
  /** A misbehaving site that describes a PRIVATE row's files on a row that is not a pending turn (the relay must not fetch them). */
  serveFilesAlways = false;
  /** The runtime gateway's allow-list as it is today: `conversation_id` on a reply or an edit is a 400 `INVALID_REQUEST` (a body field it does not name). */
  oldGateway = false;
  /** The private-conversations switch AT THE SITE: off, no private row is served and a reply naming a conversation is refused. */
  privateOn = true;
  private nextSeq = 1;
  private nextFile = 1;
  private server: Server | null = null;
  private waiters = new Set<() => void>();
  origin = "";

  constructor(readonly exchangeKey: string, tripId: string) {
    this.trips.add(tripId);
  }

  async listen(): Promise<void> {
    this.server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    for (const wake of this.waiters) wake();
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server ? this.server.close(() => resolve()) : resolve());
  }

  /** A member writes. */
  post(author: string, text: string, options: { conversation?: { id: number; parties: string[]; withBot?: boolean }; addressed?: boolean; ageMs?: number; state?: SiteRow["relay_state"]; displayName?: string; quote?: unknown; files?: Array<{ name: string; bytes: Buffer; mime: string }>; location?: SiteRow["location"] } = {}): SiteRow {
    const addressed = options.addressed === false ? 0 : 1;
    const row: SiteRow = {
      seq: this.nextSeq++, author_kind: "member", author, display_name: options.displayName ?? author[0]!.toUpperCase() + author.slice(1), text, addressed,
      relay_state: options.state ?? (addressed ? "pending" : "local"),
      created_at: new Date(Date.now() - (options.ageMs ?? 0)).toISOString(),
    };
    if (options.files?.length) {
      row.attachments = options.files.map((f, i) => {
        const id = (this.nextFile++).toString(16).padStart(30, "0") + i.toString(16).padStart(2, "0");
        this.files.set(id, { bytes: f.bytes, mime: f.mime });
        return { id, filename: f.name, mime: f.mime, size: f.bytes.length };
      });
    }
    if (options.location) row.location = options.location;
    if (options.conversation) row.conversation = options.conversation;
    if (options.quote !== undefined) row.quote = options.quote;
    this.rows.push(row);
    for (const wake of this.waiters) wake();
    return row;
  }

  /** A member writes in a private conversation WITH the companion: `parties` are the people's display names, the writer's among them. */
  postPrivate(author: string, text: string, conversation: { id: number; parties: string[]; withBot?: boolean }, options: Parameters<FakeWebChatSite["post"]>[2] = {}): SiteRow {
    return this.post(author, text, { ...options, conversation });
  }

  row(seq: number): SiteRow | undefined { return this.rows.find((r) => r.seq === seq); }
  companionRows(): SiteRow[] { return this.rows.filter((r) => r.author_kind === "companion"); }
  count(method: string, route: string): number { return this.requests.filter((r) => r.method === method && r.path.endsWith(`/chat/${route}`)).length; }
  ofRoute(route: string): RecordedRequest[] { return this.requests.filter((r) => r.path.endsWith(`/chat/${route}`) || r.path.includes(`/chat/${route}/`)); }

  private sweep(): void {
    const cutoff = Date.now() - EXPIRES_MS;
    for (const r of this.rows) {
      // The site expires what is still pending after ten minutes; a test that wants the relay to see a stale row as `pending` (the
      // site not having swept yet) sets `relay_state` back after posting.
      if (r.author_kind === "member" && r.addressed === 1 && r.relay_state === "pending" && Date.parse(r.created_at) < cutoff && !this.noSweep) r.relay_state = "expired";
    }
  }
  noSweep = false;

  private async readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (!chunks.length) return null;
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { return null; }
  }

  private async handle(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    const body = req.method === "GET" ? null : await this.readBody(req);
    const record: RecordedRequest = { method: req.method ?? "", path: url.pathname, query: url.search, body, status: 0 };
    this.requests.push(record);
    const finish = (status: number, json?: unknown) => {
      record.status = status;
      if (json === undefined) { res.writeHead(status, { "content-length": 0 }); res.end(); return; }
      const text = JSON.stringify(json);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.headers["x-api-key"] !== this.exchangeKey) return finish(401);
    const match = /^\/internal\/t\/([^/]+)\/chat\/(.*)$/.exec(url.pathname);
    if (!match) return finish(404);
    if (!this.trips.has(decodeURIComponent(match[1]!))) return finish(403);
    const rest = match[2]!;
    if (rest === "pending" && req.method === "GET") return this.pending(url, finish, res, record);
    if (!this.featureOn) return finish(409, { error: "feature_off" });

    const media = req.method === "GET" && /^media\/([0-9a-f]{32})$/.exec(rest);
    if (media) {
      this.sweep();
      const id = media[1]!;
      const file = this.files.get(id);
      const row = this.rows.find((r) => r.attachments?.some((a) => a.id === id));
      if (!file || !row || row.author_kind !== "member" || row.addressed !== 1 || row.relay_state !== "pending") return finish(404, { error: "not_found" });
      // S4b: a PRIVATE row's file is served on the same terms and one more, as the site's SERVABLE rule says: the switch is on and the conversation has the companion.
      if (row.conversation && (!this.privateOn || row.conversation.withBot === false)) return finish(404, { error: "not_found" });
      if (this.mediaFails.has(id)) return finish(502, { error: "UPSTREAM_ERROR" });
      record.status = 200;
      res.writeHead(200, { "content-type": file.mime, "content-length": file.bytes.length });
      res.end(file.bytes);
      return;
    }
    if (req.method === "POST" && rest === "ack") {
      this.sweep();
      if (this.oldAck && body && Object.keys(body).some((k) => k !== "tripId" && k !== "seq")) return finish(400, { error: "invalid_request" });
      const seq = Number(body?.seq);
      const row = this.rows.find((r) => r.seq === seq && r.author_kind === "member" && (!r.conversation || this.privateOn));
      if (!row) return finish(404, { error: "not_found" });
      if (this.ackAnswersExpired.has(seq)) { row.relay_state = "expired"; return finish(200, { seq, relay_state: "expired" }); }
      if (Array.isArray(body?.read_attachments)) row.read = [...(row.read ?? []), ...(body.read_attachments as string[])];
      if (row.addressed === 1 && row.relay_state === "pending") row.relay_state = "delivered";
      return finish(200, { seq, relay_state: row.relay_state });
    }
    if (req.method === "POST" && rest === "state") {
      this.sweep();
      const seq = Number(body?.seq);
      const target = body?.relay_state;
      const row = this.rows.find((r) => r.seq === seq && r.author_kind === "member" && (!r.conversation || this.privateOn));
      if (!row) return finish(404, { error: "not_found" });
      if (row.relay_state === target) return finish(200, { seq, relay_state: target });
      const allowed: Record<string, string[]> = { delivered: ["answered", "unanswered"], unanswered: ["answered"], pending: ["expired"], ...(this.predatesPromotion ? {} : { local: ["delivered"] }) };
      const wrongKind = row.relay_state === "local" && row.addressed !== 0; // the site's own guard: only an unaddressed row is promoted
      if (wrongKind || !(allowed[row.relay_state] ?? []).includes(String(target))) return finish(409, { error: "transition_not_allowed", relay_state: row.relay_state });
      row.relay_state = target as SiteRow["relay_state"];
      return finish(200, { seq, relay_state: target });
    }
    if (req.method === "POST" && rest === "messages") {
      const id = body?.request_id;
      if (typeof body?.text !== "string" || !body.text || typeof id !== "string" || !/^[A-Za-z0-9_.:-]{1,64}$/.test(id)) return finish(400, { error: "invalid_request" });
      const again = this.rows.find((r) => r.author_kind === "companion" && r.request_id === id);
      if (again) return finish(200, { seq: again.seq });
      const replyTo = body.reply_to_seq === undefined ? null : Number(body.reply_to_seq);
      if (this.oldGateway && body.conversation_id !== undefined) return finish(400, { error: "INVALID_REQUEST" });
      const claimed = body.conversation_id === undefined ? null : Number(body.conversation_id);
      const turn = replyTo === null ? null : this.rows.find((r) => r.seq === replyTo && r.author_kind === "member") ?? null;
      const turnConversation = turn?.conversation?.id ?? null;
      // The site's own binding (server/trip-chat.js `bindReply`): a private turn and a claimed conversation must be the same one, both ways.
      if ((turnConversation !== null || claimed !== null) && (turnConversation !== claimed || !this.privateOn)) return finish(409, { error: "conversation_refused" });
      const target = turn;
      if (replyTo !== null && !target) return finish(404, { error: "reply_to_not_found" });
      if (target?.relay_state === "delivered" || target?.relay_state === "unanswered") target.relay_state = "answered";
      const row: SiteRow = { seq: this.nextSeq++, author_kind: "companion", author: null, display_name: "", text: body.text, addressed: 1, relay_state: "local", created_at: new Date().toISOString(), request_id: id, reply_to: replyTo, conversation_id: claimed };
      this.rows.push(row);
      this.status = null; // a companion row clears the status line, as the real site does in the same write
      return finish(201, { seq: row.seq });
    }
    const edit = req.method === "PATCH" && /^messages\/([1-9]\d{0,14})$/.exec(rest);
    if (edit) {
      if (this.oldGateway && body?.conversation_id !== undefined) return finish(400, { error: "INVALID_REQUEST" });
      const claimedEdit = body?.conversation_id === undefined ? null : Number(body.conversation_id);
      const row = this.rows.find((r) => r.seq === Number(edit[1]) && r.author_kind === "companion");
      if (!row || typeof body?.text !== "string" || !body.text || (row.conversation_id ?? null) !== claimedEdit) return finish(404, { error: "not_found" });
      row.text = body.text;
      return finish(200, { seq: row.seq });
    }
    if (req.method === "POST" && rest === "typing") {
      const seconds = body?.seconds;
      if (!Number.isInteger(seconds) || (seconds as number) < 0 || (seconds as number) > 10) return finish(400, { error: "invalid_request" });
      this.typingSeconds = seconds as number;
      return finish(200, { ok: true });
    }
    if (req.method === "POST" && rest === "status") {
      if (this.noStatusRoute) return finish(404);
      if (body?.key === null) { this.status = null; this.statusLog.push(null); return finish(200, { ok: true }); }
      const seconds = body?.seconds;
      if (body?.key !== "checking" || !Number.isInteger(seconds) || (seconds as number) < 1 || (seconds as number) > 180) return finish(400, { error: "invalid_request" });
      this.status = { key: "checking", seconds: seconds as number };
      this.statusLog.push("checking");
      return finish(200, { ok: true });
    }
    return finish(404);
  }

  /** The bad-site behaviours, and the switch, are read when the answer is made, so a poll already held when they change is affected too. */
  private misbehave(finish: (status: number, json?: unknown) => void, res: import("node:http").ServerResponse, record: RecordedRequest): boolean {
    if (!this.featureOn) { finish(409, { error: "feature_off" }); return true; }
    if (this.pendingMisbehaviour === "no_routes") { finish(404); return true; }
    if (this.pendingMisbehaviour === "server_error") { finish(502, { error: "UPSTREAM_ERROR" }); return true; }
    if (this.pendingMisbehaviour === "not_json") { record.status = 200; res.writeHead(200, { "content-type": "text/html" }); res.end("<html>nginx</html>"); return true; }
    if (this.pendingMisbehaviour === "truncated") {
      // Declares a body, delivers half of it, and hangs up.
      record.status = 200;
      res.writeHead(200, { "content-type": "application/json", "content-length": 500 });
      res.write('{"messages":[{"seq":1,');
      setTimeout(() => res.destroy(), 5);
      return true;
    }
    return false;
  }

  private pending(url: URL, finish: (status: number, json?: unknown) => void, res: import("node:http").ServerResponse, record: RecordedRequest): void {
    const after = Number(url.searchParams.get("after") ?? 0);
    const wait = Number(url.searchParams.get("wait") ?? 0);
    const deadline = Date.now() + wait * 1000;
    let done = false;
    // `expired` is the hold's own timer firing. A Node timer can run a millisecond before Date.now() reaches the deadline it was
    // set from, so comparing the clock alone left a poll hanging with no timer left to end it (a rare CI failure in
    // "a site built before the chat ..."). The timer firing IS the deadline.
    const check = (expired = false) => {
      if (done) return;
      this.sweep();
      const rows = this.rows.filter((r) => r.author_kind === "member" && r.seq > after && (!r.conversation || this.privateOn)).slice(0, 50);
      if (rows.length || expired === true || Date.now() >= deadline) {
        done = true; this.waiters.delete(check);
        if (this.misbehave(finish, res, record)) return;
        const messages = rows.map((r) => r.conversation ? ({
          // A private row as the site serves it: `sender`, never `author`; the people by display name; no location. Its files (S4b) are described for the
          // addressed, still-pending row only (the turn the relay is about to forward); `serveFilesAlways` is a site that describes them on any row.
          seq: r.seq, conversation_id: r.conversation.id, sender: r.author, display_name: r.display_name, text: r.text, addressed: r.addressed,
          relay_state: r.relay_state, created_at: r.created_at, parties: r.conversation.parties, with_bot: r.conversation.withBot ?? true,
          ...(r.attachments && (this.serveFilesAlways || (r.addressed === 1 && r.relay_state === "pending")) ? { attachments: r.attachments } : {}),
          ...(r.quote !== undefined ? { reply_to: r.quote } : {}),
        }) : ({
          seq: r.seq, author: r.author, display_name: r.display_name, text: r.text, addressed: r.addressed, relay_state: r.relay_state, created_at: r.created_at,
          ...(r.attachments ? { attachments: r.attachments } : {}),
          ...(r.quote !== undefined ? { reply_to: r.quote } : {}),
          ...(r.location && (this.serveLocationAlways || (r.addressed === 1 && r.relay_state === "pending")) ? { location: r.location } : {}),
        }));
        finish(200, { messages, cursor: messages.length ? messages[messages.length - 1]!.seq : after, has_more: false, ...(this.botBehavior !== undefined ? { bot_behavior: this.botBehavior } : {}) });
      }
    };
    res.on("close", () => { done = true; this.waiters.delete(check); });
    // A site that is misbehaving does not hold the poll: it answers at once, as a broken one would.
    if (this.pendingMisbehaviour || !this.featureOn) { done = true; this.misbehave(finish, res, record); return; }
    check();
    if (!done) { this.waiters.add(check); const t = setTimeout(() => check(true), Math.max(0, deadline - Date.now())); t.unref?.(); }
  }
}
