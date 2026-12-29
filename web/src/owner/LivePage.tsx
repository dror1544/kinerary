import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { OwnerApiError } from "./owner-api";
import { documentStoreLine, sendRefusalsLine } from "./ops-api";
import { plural, switchTitle, tripStateWords, whenOrNever } from "./words";
import { liveApi, type HealthStatus, type LiveChange, type LiveHealth, type LiveMessage, type LiveSnapshot, type LiveTripRow } from "./live-api";

/**
 * The owner's Live page (slice S4): which trips are active and what is being said on each channel (counts only), what changed on each
 * trip, and whether the relay, the companions' gateways and the WhatsApp bridge are up.
 *
 * NOTHING ON THIS PAGE IS WHAT A PERSON SAID OR WHO THEY ARE. A message is a time, a trip, a channel, a direction and an outcome word; a
 * trip is its slug (as on the Trips page). The page reads the snapshot (`GET /v1/owner/live/snapshot`) and then the stream
 * (`GET /v1/owner/live?after=<cursor>`), the same two routes a read key can call.
 *
 * THE SNAPSHOT IS THE TRUTH FOR COUNTS. The stream tells the page that something happened; the page then re-reads the snapshot (at most
 * once every few seconds) rather than counting events itself, so "the last five minutes" decays correctly and a missed event cannot drift
 * a number. The stream's own contribution is the feed of recent messages, the changes, the health words and the "live" light.
 */

const stamp = (value: string | null) => whenOrNever(value);
const REFRESH_MS = 30_000;
const THROTTLE_MS = 3_000;
const FEED_MAX = 30;
const CHANGES_MAX = 100;

/** "12 s ago", "3 min ago", "2 h ago". */
function ago(value: string | null, now: number): string {
  if (!value) return "never";
  const seconds = Math.max(0, Math.round((now - Date.parse(value)) / 1000));
  if (seconds < 90) return `${seconds} s ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min ago`;
  return `${Math.round(seconds / 3600)} h ago`;
}

const CHANNEL_LABEL: Record<string, string> = { telegram: "Telegram", whatsapp: "WhatsApp", web: "Web chat", unknown: "Unknown channel" };
const STATUS_LABEL: Record<HealthStatus, string> = { ok: "OK", degraded: "Degraded", down: "Down", stale: "Stale", unknown: "Not reported" };

function describeChange(change: LiveChange): string {
  switch (change.kind) {
    case "lifecycle": return `Now ${tripStateWords(change.state).toLowerCase()}${change.suspended ? ", suspended" : ""}`;
    case "plan_change": return "The plan changed; the group was told";
    case "release_rolled": return `Release ${change.to} rolled: ${change.result}${change.failedStep ? ` (failed at ${change.failedStep})` : ""}`;
    case "admin_action": return `Operator action: ${change.action}`;
    case "switch_changed": return describeSwitchChange(change);
  }
}

const SWITCH_SCOPE: Record<string, string> = { trip: "for this trip", all_trips: "for every trip", new_trips: "for new trips" };
/** "Web chat turned on for this trip". The server's field names are read in both spellings, and a missing one reads as nothing. */
function describeSwitchChange(change: Extract<LiveChange, { kind: "switch_changed" }>): string {
  const raw = change as unknown as Record<string, unknown>;
  const name = typeof raw.switch === "string" ? raw.switch : typeof raw.name === "string" ? raw.name : "";
  const on = typeof raw.on === "boolean" ? raw.on : raw.enabled === true;
  const scope = typeof raw.scope === "string" ? SWITCH_SCOPE[raw.scope] : undefined;
  return `${name ? switchTitle(name) : "An unnamed switch"} turned ${on ? "on" : "off"}${scope ? ` ${scope}` : ""}`;
}

const ROLE_LABEL: Record<string, string> = { organizer: "an organizer", member: "a group member", unknown: "someone not linked to the trip" };
/** "3 organizers, 8 members, 0 unknown": the split of a count by the sender's role, never a person. */
const byRole = (c: { organizer: number; member: number; unknown: number }) => `${c.organizer} org · ${plural(c.member, "member")} · ${c.unknown} unknown`;

const describeMessage = (m: LiveMessage): string => {
  const from = m.role ? ` from ${ROLE_LABEL[m.role]}` : "";
  if (m.direction === "in") return m.kind === "ignored_not_addressed" ? `message${from}, not for the companion` : m.kind === "turn_lost" ? `message${from}, companion unreachable` : `message${from} to the companion`;
  return m.outcome === "reply_delivered" ? "companion replied" : m.outcome === "failed_delivery" ? "reply failed to send" : "reply held back";
};

export default function LivePage() {
  const queryClient = useQueryClient();
  const snapshot = useQuery({ queryKey: ["owner-live"], queryFn: liveApi.snapshot, retry: false, refetchInterval: REFRESH_MS });
  const [status, setStatus] = useState<"connecting" | "live" | "reconnecting" | "closed">("connecting");
  const [lastBeat, setLastBeat] = useState<string | null>(null);
  const [feed, setFeed] = useState<LiveMessage[]>([]);
  const [streamChanges, setStreamChanges] = useState<LiveChange[]>([]);
  const [streamHealth, setStreamHealth] = useState<LiveHealth | null>(null);
  // Where the stream starts. Set once from the first snapshot, and again after a `resync`.
  const [startCursor, setStartCursor] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 5_000); return () => clearInterval(t); }, []);
  useEffect(() => { if (startCursor === null && snapshot.data) setStartCursor(snapshot.data.cursor); }, [snapshot.data, startCursor]);

  useEffect(() => {
    if (startCursor === null || typeof EventSource === "undefined") return undefined;
    const source = new EventSource(liveApi.streamUrl(startCursor));
    const parse = <T,>(event: Event): T | null => { try { return JSON.parse((event as MessageEvent<string>).data) as T; } catch { return null; } };
    const refreshSoon = () => {
      if (refreshTimer.current) return;
      refreshTimer.current = setTimeout(() => { refreshTimer.current = null; void queryClient.invalidateQueries({ queryKey: ["owner-live"] }); }, THROTTLE_MS);
    };
    source.onopen = () => setStatus("live");
    source.onerror = () => setStatus(source.readyState === EventSource.CLOSED ? "closed" : "reconnecting");
    source.addEventListener("message", (event) => {
      const message = parse<LiveMessage>(event);
      if (!message) return;
      setFeed((current) => [message, ...current.filter((m) => m.seq !== message.seq)].slice(0, FEED_MAX));
      refreshSoon();
    });
    source.addEventListener("change", (event) => {
      const change = parse<LiveChange>(event);
      if (!change) return;
      setStreamChanges((current) => [change, ...current].slice(0, CHANGES_MAX));
      refreshSoon();
    });
    source.addEventListener("health", (event) => { const health = parse<LiveHealth>(event); if (health) setStreamHealth(health); });
    source.addEventListener("heartbeat", (event) => { const beat = parse<{ at: string }>(event); if (beat) { setLastBeat(beat.at); setStatus("live"); } });
    // The server could not replay what this page missed: read the truth again and start the stream from it.
    source.addEventListener("resync", () => {
      source.close();
      setFeed([]);
      void snapshot.refetch().then((result) => { if (result.data) setStartCursor(result.data.cursor); });
    });
    source.addEventListener("closed", (event) => {
      const closed = parse<{ reason: string }>(event);
      source.close();
      setStatus("closed");
      // The owner's session or key ended: forget who was signed in and ask again, and the page's guard sends them to sign-in. (A plain
      // invalidation would keep the old answer while the new request fails, and the page would stay on a stream that is gone.)
      if (closed?.reason === "auth") void queryClient.resetQueries({ queryKey: ["owner-session"] });
    });
    return () => {
      source.close();
      if (refreshTimer.current) { clearTimeout(refreshTimer.current); refreshTimer.current = null; }
    };
    // `snapshot.refetch` is stable enough for the one place it is used; the stream restarts only when its start cursor changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startCursor, queryClient]);

  // The live view is a switch on the server: with it off, the paths answer the 404 of any unknown path.
  if (snapshot.error instanceof OwnerApiError && snapshot.error.status === 404) {
    return (
      <>
        <div className="page-title"><div><p className="eyebrow">Right now</p><h1>Live</h1></div></div>
        <div className="notice" role="alert">The live view is off on this server (OWNER_LIVE_ENABLED is not set to 1 for the API).</div>
      </>
    );
  }

  const data: LiveSnapshot | undefined = snapshot.data;
  // A health frame from the stream is newer than the snapshot's, but it may not carry the two facts the relay records (the snapshot does).
  const health = streamHealth ? { ...data?.health, ...streamHealth } : data?.health ?? null;
  const slugOf = (id: string | null) => (id === null ? "All trips" : data?.trips.find((t) => t.id === id)?.slug ?? data?.tripSlugs?.[id] ?? id);
  // The stream's changes first (newest), then the snapshot's, without the ones the stream already showed.
  const changeKey = (c: LiveChange) => `${c.kind}|${c.trip}|${c.at}${c.kind === "switch_changed" ? `|${describeSwitchChange(c)}` : ""}`;
  const seen = new Set(streamChanges.map(changeKey));
  const timeline = [...streamChanges, ...(data?.changes ?? []).filter((c) => !seen.has(changeKey(c)))]
    .sort((a, b) => b.at.localeCompare(a.at)).slice(0, CHANGES_MAX);

  return (
    <>
      <div className="page-title">
        <div><p className="eyebrow">Right now</p><h1>Live</h1></div>
        <span className="subtle" role="status" aria-label="Stream status">
          {status === "live" ? `● Live${lastBeat ? `, heartbeat ${ago(lastBeat, now)}` : ""}` : status === "connecting" ? "Connecting…" : status === "reconnecting" ? "Reconnecting…" : "Not connected"}
        </span>
      </div>
      {snapshot.isPending && <p role="status">Loading the live view…</p>}
      {snapshot.isError && <div className="notice" role="alert">Could not load the live view.</div>}

      {health && <HealthPanel health={health} now={now} />}

      {data && (
        <>
          <h2>Active trips</h2>
          {data.trips.length === 0 ? <p>No active trips.</p> : <ActiveTrips trips={data.trips} now={now} />}
          <p className="subtle">Counts are messages, not people. "Today" is the UTC day, since {stamp(data.windows.todaySince)}.</p>
        </>
      )}

      <h2>Recent messages</h2>
      {feed.length === 0 ? <p className="subtle">Nothing yet since this page opened. A message appears here within a few seconds of being sent; its words are never shown.</p> : (
        <table className="owner-stack-table" aria-label="Recent messages">
          <thead><tr><th>When</th><th>Trip</th><th>Channel</th><th>What</th></tr></thead>
          <tbody>
            {feed.map((m) => (
              <tr key={m.seq}><td data-label="When">{new Date(m.at).toLocaleTimeString()}</td><td data-label="Trip">{slugOf(m.trip)}</td><td data-label="Channel">{CHANNEL_LABEL[m.channel] ?? m.channel}</td><td className="stack-wide" data-label="What">{m.direction === "in" ? "In" : "Out"}: {describeMessage(m)}</td></tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Trip changes</h2>
      {timeline.length === 0 ? <p className="subtle">No changes in the last day.</p> : (
        <table className="owner-stack-table" aria-label="Trip changes">
          <thead><tr><th>When</th><th>Trip</th><th>Change</th></tr></thead>
          <tbody>
            {timeline.map((c, index) => (
              <tr key={`${c.kind}-${c.trip}-${c.at}-${index}`}><td data-label="When">{stamp(c.at)}</td><td data-label="Trip">{slugOf(c.trip)}</td><td className="stack-wide" data-label="Change">{describeChange(c)}</td></tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function ActiveTrips({ trips, now }: { trips: LiveTripRow[]; now: number }) {
  return (
    <div className="table-scroll">
    <table className="owner-stack-table events-table" aria-label="Active trips">
      <thead>
        <tr><th>Trip</th><th>State</th><th>Release</th><th>Channel</th><th>Last in</th><th>Last out</th><th className="num">In, 5 min</th><th className="num">Out, 5 min</th><th className="num">In, today</th><th className="num">Out, today</th><th>Who wrote, today</th></tr>
      </thead>
      <tbody>
        {trips.flatMap((trip) => {
          const head = (
            <>
              <td className="stack-title slug-cell" title={trip.slug}>{trip.slug}{trip.activeNow ? " ●" : ""}</td><td data-label="State">{tripStateWords(trip.state)}</td>
              <td data-label="Release">{trip.release ? `${trip.release.revision} (${trip.release.status})` : "unknown"}</td>
            </>
          );
          if (trip.channels.length === 0) {
            return [<tr key={trip.id}>{head}<td colSpan={8} className="subtle">No messages recorded</td></tr>];
          }
          return trip.channels.map((c, index) => (
            <tr key={`${trip.id}-${c.channel}`}>
              {index === 0 ? head : <><td className="stack-title stack-repeat slug-cell"><span>{trip.slug}</span></td><td /><td /></>}
              <td data-label="Channel">{CHANNEL_LABEL[c.channel] ?? c.channel}</td><td data-label="Last in">{ago(c.lastInAt, now)}</td><td data-label="Last out">{ago(c.lastOutAt, now)}</td>
              <td className="num" data-label="In, 5 min">{c.in5m}</td><td className="num" data-label="Out, 5 min">{c.out5m}</td><td className="num" data-label="In, today">{c.inToday}</td><td className="num" data-label="Out, today">{c.outToday}</td><td className="subtle" data-label="Who wrote, today">{byRole(c.inTodayByRole)}</td>
            </tr>
          ));
        })}
      </tbody>
    </table>
    </div>
  );
}

function HealthPanel({ health, now }: { health: LiveHealth; now: number }) {
  const gateways = health.gateways;
  const rows: Array<{ name: string; status: HealthStatus; detail: string }> = [
    {
      name: "Relay", status: health.relay.status,
      detail: health.relay.observedAt ? `last heartbeat ${ago(health.relay.observedAt, now)}` : "has not reported: the relay writes a heartbeat only with OWNER_LIVE_ENABLED=1",
    },
    {
      name: "WhatsApp bridge", status: health.whatsappBridge.status,
      detail: health.whatsappBridge.observedAt ? `${(health.whatsappBridge.state ?? "").replace(/_/g, " ")}, reported ${ago(health.whatsappBridge.observedAt, now)}` : "has not reported (no WhatsApp on this relay, or it has not answered yet)",
    },
    {
      name: "Companion gateways", status: gateways.status,
      detail: `${gateways.running} running, ${gateways.stopped} stopped${gateways.wantedButNotRunning ? `, ${gateways.wantedButNotRunning} wanted but not running` : ""}${gateways.duplicate ? `, ${gateways.duplicate} duplicated` : ""}${gateways.failing ? `, ${gateways.failing} failing to change` : ""}; last sweep ${ago(gateways.lastSweepAt, now)}`,
    },
    { name: "Database", status: health.database.status, detail: "answering" },
    {
      name: "Message feed", status: health.events.status,
      detail: health.events.lastEventAt ? `newest message ${ago(health.events.lastEventAt, now)}` : "no message has been recorded: if trips are in use, assistant events are not being recorded (ASSISTANT_EVENTS_ENABLED on the relay)",
    },
  ];
  // Two facts the relay records, each one line under the table, and only when there is something to say.
  const store = documentStoreLine(health.documentStore);
  const sends = sendRefusalsLine(health.systemSendRefusals);
  return (
    <>
      <h2>Health</h2>
      <table className="owner-stack-table" aria-label="Health">
        <thead><tr><th>Part</th><th>Status</th><th>Detail</th></tr></thead>
        <tbody>
          {rows.map((r) => <tr key={r.name}><td className="stack-title">{r.name}</td><td data-label="Status">{STATUS_LABEL[r.status]}</td><td className="stack-wide">{r.detail}</td></tr>)}
        </tbody>
      </table>
      {store || sends ? (
        <ul className="health-facts" aria-label="More health facts">
          {store ? <li>{store}{health.documentStore?.at ? <span className="subtle"> since {ago(health.documentStore.at, now)}</span> : null}</li> : null}
          {sends ? <li>{sends.text}{sends.detail ? <span className="subtle"> ({sends.detail})</span> : null}</li> : null}
        </ul>
      ) : null}
    </>
  );
}
