import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, CircleCheck, Minus, TriangleAlert } from "lucide-react";
import { ApiError, getCompanion, setCompanion, type Companion, type CompanionLevel, type CompanionStatus, type CompanionStatusRow, type RenamePolicy } from "../../api";
import type { TileState } from "../../components/ServiceTile";

/**
 * The Companion tile and its panel (docs/specs/sprint-9/x-dashboard-user-pages.md, S5a): the companion's name, and how it behaves in
 * the trip's groups, Telegram and WhatsApp. The server owns both (the same stores `/name` and `/proactive` write), so nothing here is optimistic:
 * a control moves only when the server answers, and what it answers is what the companion will do from its next message.
 */
export const COMPANION_KEY = (tripId: string) => ["companion", tripId];

const LEVELS: ReadonlyArray<{ level: CompanionLevel; label: string; hint: string }> = [
  { level: 1, label: "Waits to be called", hint: "Answers only when someone uses its name, @mentions it or replies to it." },
  { level: 2, label: "Follows the chat", hint: "Also answers follow-ups in a conversation it is already part of." },
  { level: 3, label: "Joins in", hint: "Also joins in when it judges a message is meant for it." },
];
const levelLabel = (level: CompanionLevel) => LEVELS.find((entry) => entry.level === level)!.label;

/** The tile's one line: what the companion does in the groups, as it ACTS (the effective level), never as stored. */
export function companionState(companion: Companion): string {
  if (companion.groups === 0 || companion.effectiveLevel === null) return "Not in a group yet";
  if (companion.effectiveLevel === "mixed") return `${companion.groups} groups, mixed`;
  return levelLabel(companion.effectiveLevel);
}

/**
 * The tile's pill for a status: the tile's own state (its tint) AND a word, so the state is never carried by colour alone. Resting, starting
 * and unknown are neutral on purpose: a companion that sleeps until someone writes is not an alert, and one we cannot read is not a fault.
 */
export function companionStatusPill(status: CompanionStatus): { state: TileState; label: string } {
  switch (status.state) {
    case "online": return { state: "on", label: "Online" };
    case "resting": return { state: "plain", label: "Resting" };
    case "starting": return { state: "plain", label: "Starting" };
    case "chat": return { state: "attention", label: "Needs a chat" };
    case "trip": return { state: "attention", label: "Can't read trip" };
    case "offline": return { state: "attention", label: "Not answering" };
    case "unknown": return { state: "plain", label: "Unknown" };
  }
}

const MARK_WORD: Record<CompanionStatusRow["mark"], string> = { ok: "OK", warn: "Needs attention", unknown: "Unknown" };
const MARK_ICON = { ok: CircleCheck, warn: TriangleAlert, unknown: Minus } as const;

/** "As of 14:05": the time of the last check the control plane made, in the viewer's own clock. Nothing here claims to be live. */
function asOfSentence(asOf: string | null): string {
  if (!asOf || Number.isNaN(Date.parse(asOf))) return "Not checked recently.";
  return `As of ${new Date(asOf).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. Updated every few minutes, not live.`;
}

/** The top of the panel: the state in words with its pill, then Awake, In your chats, Connected to the trip: a mark, a line, and what to do when it is wrong. */
export function CompanionStatusBlock({ tripId, status }: { tripId: string; status: CompanionStatus }) {
  const pill = companionStatusPill(status);
  const headingId = `companion-status-${tripId}`;
  return (
    <section className="v2-companion-status" aria-labelledby={headingId}>
      <div className="v2-companion-status-head">
        <strong id={headingId}>{status.line}</strong>
        <span className={`state-pill state-pill-${pill.state}`}>{pill.label}</span>
      </div>
      <ul className="v2-companion-status-rows">
        {status.rows.map((row) => {
          const Icon = MARK_ICON[row.mark];
          return (
            <li key={row.key} className={`v2-companion-status-row v2-companion-status-row-${row.mark}`}>
              <Icon size={20} aria-hidden="true" />
              <span className="v2-companion-status-text">
                <strong>{row.title}<span className="v2-visually-hidden">: {MARK_WORD[row.mark]}</span></strong>
                <span>{row.line}</span>
                {row.todo && <span className="v2-companion-status-todo">{row.todo}</span>}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="subtle">{asOfSentence(status.asOf)}</p>
    </section>
  );
}

/** "1 Telegram, 2 WhatsApp": the groups by app, an app with none left out. */
export function groupsByApp(platforms: Companion["platforms"]): string {
  return [platforms.telegram > 0 ? `${platforms.telegram} Telegram` : "", platforms.whatsapp > 0 ? `${platforms.whatsapp} WhatsApp` : ""].filter(Boolean).join(", ");
}

/** One plain sentence for any failure. The server's own words are kept only for the answers it wrote for a person. */
function sentenceFor(error: unknown, doing: "load" | "save"): string {
  if (error instanceof ApiError) {
    if (["INVALID_COMPANION_NAME", "INVALID_COMPANION_LEVEL", "INVALID_COMPANION_RENAME_POLICY", "NO_GROUPS"].includes(error.code) && error.message) return error.message;
    if (error.code === "ACCOUNT_SIGN_IN_REQUIRED") return "Sign in with your password to do this.";
    if (error.code === "RATE_LIMITED") return "Too many requests. Please wait a minute and try again.";
    if (error.code === "NOT_FOUND") return "This trip is no longer available.";
  }
  return doing === "load" ? "We could not load this. Please try again." : "We could not save this. Please try again.";
}

/** `owner`: only the trip's owner may change these (the server answers anyone else 404), so anyone else is shown them, read-only. */
export function CompanionPanel({ tripId, owner }: { tripId: string; owner: boolean }) {
  const queryClient = useQueryClient();
  const key = COMPANION_KEY(tripId);
  const query = useQuery({ queryKey: key, queryFn: () => getCompanion(tripId), retry: false });
  const [draft, setDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (change: { name?: string; level?: CompanionLevel; renamePolicy?: RenamePolicy }) => setCompanion(tripId, change),
    onSuccess: (next, change) => {
      queryClient.setQueryData(key, next);
      if (change.name !== undefined) setDraft(null);
      // A level the companion does not act on (the trip opted out of replies it was not called for) is not "used from the next
      // message": the panel's own note says so instead, and a confirmation here would contradict it.
      const held = change.level !== undefined && next.level !== null && next.level !== next.effectiveLevel;
      if (!held) setSaved(`${next.name ?? "The companion"} uses it from the next message.`);
    },
    onError: () => setSaved(null),
  });
  const companion = query.data;

  if (!companion) {
    return query.isError
      ? (
        <div className="v2-companion">
          <div className="notice" role="alert">{sentenceFor(query.error, "load")}</div>
          <button type="button" className="button button-quiet" onClick={() => void query.refetch()}>Try again</button>
        </div>
      )
      : <p className="subtle" role="status">Loading…</p>;
  }

  // What the field shows: the whole list ("Lumi / לומי"), because a save REPLACES it. Showing only the first name would drop the rest.
  const stored = companion.names.join(" / ");
  const value = draft ?? stored;
  const changed = value.trim() !== stored && value.trim() !== "";
  const name = companion.name ?? "The companion";
  const acting = companion.effectiveLevel;
  // What was set differs from what the companion does (the trip answers only when called, whatever the groups are set to).
  const held = companion.level !== null && companion.level !== acting;
  const readOnly = !owner;
  const submit = (event: FormEvent) => { event.preventDefault(); if (changed && !save.isPending) { setSaved(null); save.mutate({ name: value }); } };

  return (
    <div className="v2-companion">
      {companion.status && <CompanionStatusBlock tripId={tripId} status={companion.status} />}
      <div className="v2-companion-avatar">
        <span className="v2-companion-avatar-mark" aria-hidden="true"><Bot size={26} /></span>
        <span className="v2-companion-avatar-text"><strong>Picture</strong><span>Coming later</span></span>
      </div>

      <form className="v2-companion-field" onSubmit={submit}>
        <label htmlFor={`companion-name-${tripId}`}><strong>Name</strong></label>
        <input
          id={`companion-name-${tripId}`} type="text" value={value} maxLength={200} autoComplete="off" spellCheck={false}
          aria-describedby={`companion-name-hint-${tripId}`} disabled={save.isPending} readOnly={readOnly}
          onChange={(event) => { setDraft(event.target.value); setSaved(null); save.reset(); }}
        />
        <p id={`companion-name-hint-${tripId}`} className="subtle">Up to 3 names, separated by a slash. It answers to each, and saving replaces the old ones.</p>
        {!readOnly && <button type="submit" className="button" disabled={!changed || save.isPending}>{save.isPending && save.variables?.name !== undefined ? "Saving…" : "Save name"}</button>}
      </form>

      <div className="v2-companion-level" role="group" aria-labelledby={`companion-level-${tripId}`}>
        <strong id={`companion-level-${tripId}`}>In groups, {name}</strong>
        {companion.groups === 0
          ? <p className="subtle">The companion is not in a group yet. Once it is, you can choose here how it behaves there.</p>
          : (
            <>
              <div className="v2-segmented">
                {LEVELS.map((entry) => (
                  <button
                    key={entry.level} type="button" className="v2-segment" aria-pressed={acting === entry.level} disabled={save.isPending || readOnly}
                    onClick={() => { if (acting !== entry.level || held) { setSaved(null); save.mutate({ level: entry.level }); } }}
                  >
                    {entry.label}
                  </button>
                ))}
              </div>
              <p className="subtle">
                {typeof acting === "number" ? LEVELS.find((entry) => entry.level === acting)!.hint : `Your ${companion.groups} groups are set differently. Choose one to set them all the same.`}
              </p>
              {held && <p className="notice" role="status">This trip is set so the companion answers only when it is called, so the choice you made for groups has no effect for now.</p>}
            </>
          )}
        {companion.groups > 0 && (
          <>
            <p className="subtle">{`Applies to every group of this trip: ${groupsByApp(companion.platforms)}.`}</p>
            {/* WhatsApp has no router command, so /proactive is a Telegram group's alone: say it only when there is one. */}
            {companion.platforms.telegram > 0 && <p className="subtle">A Telegram group's own /proactive command still changes that group alone.</p>}
          </>
        )}
      </div>

      {/* Who may rename it: saved the moment it is changed, like the level, and moved only by the server's answer (the box shows what
          the server holds, never what was clicked). Checked is the default: only organizers. */}
      <div className="v2-companion-level">
        <div className="trip-photo-switch">
        <label htmlFor={`companion-rename-${tripId}`} style={{ minHeight: 44 }}>
          <input
            id={`companion-rename-${tripId}`} type="checkbox" checked={companion.renamePolicy === "organizers"} disabled={readOnly}
            aria-describedby={companion.renamePolicy === "everyone" ? `companion-rename-hint-${tripId}` : undefined}
            onChange={() => { if (save.isPending) return; setSaved(null); save.mutate({ renamePolicy: companion.renamePolicy === "organizers" ? "everyone" : "organizers" }); }}
          />
          <span>Only organizers can rename {companion.name ?? "the companion"}</span>
        </label>
        </div>
        {companion.renamePolicy === "everyone" && (
          <p id={`companion-rename-hint-${tripId}`} className="subtle">Anyone in the chats can then rename {companion.name ?? "the companion"}, including people who aren't on the trip.</p>
        )}
      </div>

      {readOnly && <p className="notice" role="status">Only the trip's owner can change this.</p>}
      {saved && <p className="notice" role="status">{saved}</p>}
      {save.isError && <div className="notice" role="alert">{sentenceFor(save.error, "save")}</div>}
    </div>
  );
}
