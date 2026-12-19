import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ownerApi } from "./owner-api";
import {
  announcementsApi, describeAnnouncementError,
  type Announcement, type AnnouncementChannel, type AnnouncementDraft, type AnnouncementPreview, type AnnouncementRow, type ChannelPreview,
} from "./announcements-api";

/**
 * The owner's Announcements page (slice S6): write one announcement in Hebrew and English, choose who and where, see how many people it
 * would reach on each channel, test it on yourself, send it, and read the history. Everything here is a call to `/v1/owner/announcements/*`
 * that an act key can make too (AC-8); nothing the page shows is a name, an address or a chat: counts and results only.
 * A sent announcement is read-only: it can be followed by another, not edited.
 */

const EMPTY: AnnouncementDraft = {
  subjectEn: "", subjectHe: "", textEn: "", textHe: "",
  audience: { kind: "organizers", state: null, tripId: null }, channels: ["telegram_dm"], groupPost: false,
};
const stamp = (value: string | null) => (value ? new Date(value).toLocaleString() : "");
const draftOf = (a: Announcement): AnnouncementDraft => ({ subjectEn: a.subjectEn, subjectHe: a.subjectHe, textEn: a.textEn, textHe: a.textHe, audience: a.audience, channels: a.channels, groupPost: a.groupPost });

function total(row: AnnouncementRow, word: string): number {
  return (row.deliveries.email[word] ?? 0) + (row.deliveries.telegram_dm[word] ?? 0) + (row.deliveries.telegram_group[word] ?? 0);
}

function ChannelLine({ label, preview }: { label: string; preview: ChannelPreview | undefined }) {
  if (!preview) return null;
  const e = preview.excluded;
  return (
    <li>
      <strong>{label}:</strong> {preview.available ? `${preview.recipients} will get it` : "not available on this server"}
      {preview.available && (
        <span className="subtle"> ({e.optedOut} opted out{e.noAddress !== undefined ? `, ${e.noAddress} with no address` : ""}{e.noChat !== undefined ? `, ${e.noChat} with no chat` : ""})</span>
      )}
    </li>
  );
}

export default function AnnouncementsPage() {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: ["owner-announcements"], queryFn: announcementsApi.list });
  const trips = useQuery({ queryKey: ["owner-trips-for-announcements"], queryFn: ownerApi.trips });
  const consent = useQuery({ queryKey: ["owner-announcement-consent"], queryFn: announcementsApi.consent });
  const [draft, setDraft] = useState<AnnouncementDraft>(EMPTY);
  const [selected, setSelected] = useState<Announcement | null>(null);
  const [preview, setPreview] = useState<AnnouncementPreview | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const sent = selected !== null && selected.state !== "draft";
  const fail = (failure: unknown) => setMessage({ kind: "error", text: describeAnnouncementError(failure) });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["owner-announcements"] });
  const patch = (change: Partial<AnnouncementDraft>) => { setDraft((d) => ({ ...d, ...change })); setPreview(null); setConfirming(false); };

  const save = useMutation({
    mutationFn: () => (selected ? announcementsApi.update(selected.id, draft) : announcementsApi.create(draft)),
    onSuccess: (result) => { setSelected(result.announcement); setMessage({ kind: "ok", text: "Draft saved." }); refresh(); },
    onError: fail,
  });
  const showPreview = useMutation({
    // A preview is of what is saved, so an unsaved edit is saved first: the count must be the count of what would be sent.
    mutationFn: async () => {
      const saved = selected ? (await announcementsApi.update(selected.id, draft)).announcement : (await announcementsApi.create(draft)).announcement;
      setSelected(saved);
      return announcementsApi.preview(saved.id);
    },
    onSuccess: (result) => { setPreview(result); setMessage(null); refresh(); },
    onError: fail,
  });
  const test = useMutation({
    mutationFn: async (language: "en" | "he") => {
      if (!selected) throw new Error("save first");
      return announcementsApi.test(selected.id, { channels: draft.channels, language });
    },
    onSuccess: (result) => setMessage({ kind: "ok", text: `Test: ${Object.entries(result.results).map(([c, r]) => `${c.replace("_", " ")} ${r.replace("_", " ")}`).join(", ")}. It went to you only.` }),
    onError: fail,
  });
  const sendNow = useMutation({
    mutationFn: () => announcementsApi.send(selected!.id),
    onSuccess: (result) => {
      setMessage({ kind: "ok", text: `Queued: ${result.queued.telegramDm} Telegram, ${result.queued.email} email, ${result.queued.telegramGroup} group post${result.queued.telegramGroup === 1 ? "" : "s"}. Each goes out in its trip's daytime.` });
      setConfirming(false); setPreview(null); setSelected(null); setDraft(EMPTY); refresh();
    },
    onError: (failure) => { setConfirming(false); fail(failure); },
  });

  function open(row: Announcement) { setSelected(row); setDraft(draftOf(row)); setPreview(null); setConfirming(false); setMessage(null); }
  function fresh() { setSelected(null); setDraft(EMPTY); setPreview(null); setConfirming(false); setMessage(null); }
  const toggleChannel = (channel: AnnouncementChannel) => patch({ channels: draft.channels.includes(channel) ? draft.channels.filter((c) => c !== channel) : [...draft.channels, channel] });
  const rows = list.data?.announcements ?? [];
  const count = preview ? (preview.email?.recipients ?? 0) + (preview.telegramDm?.recipients ?? 0) + (preview.group?.groups ?? 0) : 0;

  return (
    <>
      <div className="page-title"><div><p className="eyebrow">Product news</p><h1>Announcements</h1></div></div>
      <p className="subtle">
        Organizers get it unless they opted out. A member gets it only after saying yes in the bot (<code>/news on</code>), and never while their trip is running.
        Never WhatsApp. Messages go out in each trip&apos;s local daytime, 09:00 to 20:00.
        {consent.data && <> Explicit choices so far: Telegram {consent.data.consent.telegram_dm.in} in / {consent.data.consent.telegram_dm.out} out; email {consent.data.consent.email.in} in / {consent.data.consent.email.out} out.</>}
      </p>
      {message && <div className="notice" role={message.kind === "error" ? "alert" : "status"}>{message.text}</div>}

      <form className="compact-form" onSubmit={(event) => { event.preventDefault(); save.mutate(); }}>
        <h2>{selected ? (sent ? "Sent announcement (read only)" : "Edit draft") : "New announcement"}</h2>
        <fieldset disabled={sent} style={{ border: 0, padding: 0 }}>
          <label>Subject (English)<input maxLength={200} value={draft.subjectEn} onChange={(e) => patch({ subjectEn: e.target.value })} /></label>
          <label>Text (English)<textarea rows={4} maxLength={3000} value={draft.textEn} onChange={(e) => patch({ textEn: e.target.value })} /></label>
          <label>נושא (עברית)<input dir="rtl" maxLength={200} value={draft.subjectHe} onChange={(e) => patch({ subjectHe: e.target.value })} /></label>
          <label>טקסט (עברית)<textarea dir="rtl" rows={4} maxLength={3000} value={draft.textHe} onChange={(e) => patch({ textHe: e.target.value })} /></label>

          <label>Audience
            <select value={draft.audience.kind} onChange={(e) => patch({ audience: { kind: e.target.value as AnnouncementDraft["audience"]["kind"], state: null, tripId: null } })}>
              <option value="organizers">Organizers (account holders)</option>
              <option value="members">Members who said yes</option>
              <option value="trip">One trip</option>
            </select>
          </label>
          {draft.audience.kind !== "trip" && (
            <label>Trips in state
              <select value={draft.audience.state ?? ""} onChange={(e) => patch({ audience: { ...draft.audience, state: (e.target.value || null) as AnnouncementDraft["audience"]["state"] } })}>
                <option value="">Any</option><option value="active">Running now</option><option value="upcoming">Upcoming</option><option value="past">Past</option>
              </select>
            </label>
          )}
          {draft.audience.kind === "trip" && (
            <label>Trip
              <select value={draft.audience.tripId ?? ""} onChange={(e) => patch({ audience: { kind: "trip", state: null, tripId: e.target.value || null } })}>
                <option value="">Choose a trip…</option>
                {(trips.data?.trips ?? []).map((t) => <option key={t.id} value={t.id}>{t.slug}</option>)}
              </select>
            </label>
          )}

          <fieldset>
            <legend>Send by</legend>
            <label><input type="checkbox" checked={draft.channels.includes("telegram_dm")} onChange={() => toggleChannel("telegram_dm")} /> Telegram direct message</label>
            <label><input type="checkbox" checked={draft.channels.includes("email")} onChange={() => toggleChannel("email")} /> Email</label>
            <label><input type="checkbox" checked={draft.groupPost} onChange={(e) => patch({ groupPost: e.target.checked })} /> Also post in each trip&apos;s Telegram group (never a trip that is running)</label>
          </fieldset>
        </fieldset>
        <div className="button-row">
          {!sent && <button className="button wide" disabled={save.isPending}>Save draft</button>}
          {!sent && <button type="button" className="button wide" disabled={showPreview.isPending || (draft.audience.kind === "trip" && !draft.audience.tripId)} onClick={() => showPreview.mutate()}>Preview recipients</button>}
          {selected && !sent && <button type="button" className="text-button" disabled={test.isPending} onClick={() => test.mutate("en")}>Send test to me (English)</button>}
          {selected && !sent && <button type="button" className="text-button" disabled={test.isPending} onClick={() => test.mutate("he")}>Send test to me (עברית)</button>}
          <button type="button" className="text-button" onClick={fresh}>New</button>
        </div>
      </form>

      {preview && (
        <section aria-label="Recipients">
          <h2>Who would get it</h2>
          <ul>
            <ChannelLine label="Telegram" preview={preview.telegramDm} />
            <ChannelLine label="Email" preview={preview.email} />
            {preview.group && (
              <li>
                <strong>Trip groups:</strong> {preview.group.groups} will be posted to
                <span className="subtle"> ({preview.group.excluded.tripRunning} running now, {preview.group.excluded.optedOut} organizer opted out, {preview.group.excluded.noGroup} with no Telegram group)</span>
              </li>
            )}
          </ul>
          {preview.audience.excludedTripRunning > 0 && <p className="subtle">{preview.audience.excludedTripRunning} member{preview.audience.excludedTripRunning === 1 ? "" : "s"} left out: their trip is running now.</p>}
          {preview.audience.excludedNoSite > 0 && <p className="subtle">{preview.audience.excludedNoSite} {preview.audience.excludedNoSite === 1 ? "person" : "people"} left out: their only trip is still being planned, so its local time cannot be read.</p>}
          {preview.readiness === "TEXT_REQUIRED" && <div className="notice" role="alert">{describeAnnouncementError({ code: "TEXT_REQUIRED" })}</div>}
          {preview.readiness === "CHANNEL_REQUIRED" && <div className="notice" role="alert">{describeAnnouncementError({ code: "CHANNEL_REQUIRED" })}</div>}
          {preview.readiness === null && !confirming && <button className="button wide" onClick={() => setConfirming(true)}>Send…</button>}
          {preview.readiness === null && confirming && (
            <p>
              Send to {count} recipient{count === 1 ? "" : "s"}? This cannot be undone or edited.{" "}
              <button className="button wide" disabled={sendNow.isPending} onClick={() => sendNow.mutate()}>Yes, send</button>{" "}
              <button className="text-button" onClick={() => setConfirming(false)}>Cancel</button>
            </p>
          )}
        </section>
      )}

      <h2>History</h2>
      {list.isPending && <p role="status">Loading announcements…</p>}
      {list.isError && <div className="notice" role="alert">Could not load announcements.</div>}
      {list.data && (rows.length === 0 ? <p>No announcements yet.</p> : (
        <table>
          <thead><tr><th>Created</th><th>Subject</th><th>State</th><th className="num">Sent</th><th className="num">Waiting</th><th className="num">Not sent</th><th /></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>{stamp(row.createdAt)}</td>
                <td>{row.subjectEn || row.subjectHe || "(no subject)"}</td>
                <td>{row.state}</td>
                <td className="num">{total(row, "sent")}</td>
                <td className="num">{total(row, "queued") + total(row, "sending")}</td>
                <td className="num">{total(row, "failed") + total(row, "opted_out") + total(row, "no_address") + total(row, "no_chat") + total(row, "trip_running") + total(row, "not_configured") + total(row, "expired") + total(row, "skipped")}</td>
                <td><button className="text-button" onClick={() => open(row)}>{row.state === "draft" ? "Edit" : "View"}</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </>
  );
}
