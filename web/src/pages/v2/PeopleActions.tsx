import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Copy } from "lucide-react";
import { ApiError, addPerson, newPersonLink, removePerson, type NewPerson, type PersonAdded, type PersonTarget } from "../../api";

/**
 * Add a person, the card that shares their link, New link and Remove (docs/specs/sprint-9/x-dashboard-user-pages.md, S6, AC-20 to AC-22).
 * The server decides who may and says so with its own answers; this file only asks, after a confirm step where an action cannot be undone,
 * and says what happened in a sentence. A person removed here loses the trip; what they published stays (the "removed member content stays" rule).
 */

/** What a refused request says, in words. The server's codes are never shown as they are. */
const ADD_SENTENCES: Record<string, string> = {
  INVALID_NAME: "Enter a name of up to 80 characters, without < or >.",
  INVALID_REQUEST: "Pick a role and an age, then try again.",
  NAME_TAKEN: "That name is already used on the trip site. Add a second word to it and try again.",
  SITE_UNAVAILABLE: "The trip site could not be reached, so nothing was changed. Please try again in a minute.",
  SITE_NEEDS_RELEASE: "This trip's site is on an older version and can't add people yet. Nothing was changed. It needs its next update first.",
  TOO_MANY_LINKS: "Too many links are waiting to be opened. Remove some that are not needed, then try again.",
  NOT_FOUND: "You can't add people to this trip.",
  ALREADY_JOINED: "This person already joined, so there is no link to make.",
  NOT_A_TRAVELLER: "This person organizes the trip and has no link.",
};
const REMOVE_SENTENCES: Record<string, string> = {
  SITE_UNAVAILABLE: "Their access here has ended, but the trip site could not be reached to take them off its list. Please try again.",
  SITE_NEEDS_RELEASE: "Their access here has ended, but this trip's site is on an older version and still lists them. It needs its next update before they can be taken off the list.",
  SITE_ROSTER_UNAVAILABLE: "The trip site could not be reached, so nothing was changed. Please try again in a minute.",
  CANNOT_REMOVE_ORGANIZER: "The trip's organizer can't be removed here.",
  OWNER_NOT_REMOVABLE: "The owner of the trip can't be removed.",
  CANNOT_REMOVE_SELF: "You can't remove yourself.",
  LAST_ORGANIZER: "The trip needs at least one organizer.",
  LAST_OWNER: "The trip needs an owner.",
  NOT_FOUND: "This person is not on the trip any more, or you can't remove them.",
};
const sentence = (error: unknown, words: Record<string, string>, fallback: string) =>
  error instanceof ApiError ? (words[error.code] ?? (error.code === "RATE_LIMITED" ? error.message : fallback)) : fallback;

const daysLeft = (expiresAt: string, now = Date.now()) => Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 86_400_000));

/** The words that go with the link, in the sender's own chat. English, as the rest of this page. */
const shareText = (added: PersonAdded, tripTitle: string) =>
  added.person.role === "organizer"
    ? `You are invited to organize ${tripTitle} on Kinerary. Open this link to join (it works once): ${added.joinUrl}`
    : `You are invited to ${tripTitle} on Kinerary. Open this link to join (it works once): ${added.joinUrl}`;

/**
 * The card a new link is shown on. Copy, WhatsApp, Telegram and Email, and what the link is: "Works once · 7 days · a new link replaces this one".
 * The link is shown only here: only its digest is stored, so closing the card ends it and a new link is the way to another one. An organizer
 * link carries its warning in full, on the card, never behind a hint.
 */
export function ShareCard({ added, tripTitle, onClose }: { added: PersonAdded; tripTitle: string; onClose: () => void }) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!result) return undefined;
    const timer = setTimeout(() => setResult(null), 2500);
    return () => clearTimeout(timer);
  }, [result]);
  const text = shareText(added, tripTitle);
  const copy = async () => {
    try { await navigator.clipboard.writeText(added.joinUrl); setResult("copied"); } catch { setResult("failed"); }
  };
  const subject = encodeURIComponent(`Your invitation to ${tripTitle}`);
  const links = {
    WhatsApp: `https://wa.me/?text=${encodeURIComponent(text)}`,
    Telegram: `https://t.me/share/url?url=${encodeURIComponent(added.joinUrl)}&text=${encodeURIComponent(text.replace(added.joinUrl, "").trim())}`,
    Email: `mailto:?subject=${subject}&body=${encodeURIComponent(text)}`,
  };
  return (
    <section className="v2-people-row" aria-label={`Link for ${added.person.name}`}>
      <strong>{added.person.name}</strong>
      <span>{added.person.role === "organizer" ? "Organizer" : "Traveller"}{added.person.ageGroup === "child" ? " · Child" : ""}</span>
      {added.person.role === "organizer" && (
        <p className="notice" role="note">
          Whoever opens this link becomes an organizer of this trip, so send it only to the person you mean. They get the organizer view of the trip site.
          They can't use this dashboard, add or remove people, or see your other trips.
        </p>
      )}
      <input type="text" readOnly aria-label="Invitation link" value={added.joinUrl} onFocus={(event) => event.currentTarget.select()} />
      <span className="v2-people-share">
        <button type="button" className="button" onClick={copy}>
          {result === "copied" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />} {result === "copied" ? "Copied" : result === "failed" ? "Couldn't copy" : "Copy"}
        </button>{" "}
        {(Object.keys(links) as Array<keyof typeof links>).map((name) => (
          <a key={name} className="button button-quiet" href={links[name]} target="_blank" rel="noopener noreferrer">{name}</a>
        ))}
      </span>
      <small className="subtle">Works once · 7 days · a new link replaces this one</small>
      <small className="subtle">Close this card and the link can't be shown again: make a new one instead.</small>
      <span><button type="button" className="button button-quiet" onClick={onClose}>Done</button></span>
    </section>
  );
}

/** "Add a person": a name, a role (Traveller / Organizer) and an age (Adult / Child). An organizer can be added by the trip's owner only. */
export function AddPerson({ tripId, tripTitle, owner }: { tripId: string; tripTitle: string; owner: boolean }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [role, setRole] = useState<NewPerson["role"]>("traveller");
  const [age, setAge] = useState<NewPerson["age"]>("adult");
  const [added, setAdded] = useState<PersonAdded | null>(null);
  const add = useMutation({
    mutationFn: (person: NewPerson) => addPerson(tripId, person),
    onSuccess: async (result) => {
      setAdded(result); setOpen(false); setName(""); setRole("traveller"); setAge("adult");
      await queryClient.invalidateQueries({ queryKey: ["people", tripId] });
    },
  });
  const submit = (event: FormEvent) => { event.preventDefault(); if (name.trim()) add.mutate({ name: name.trim(), role, age }); };
  return (
    <div className="v2-people-add">
      {added && <ShareCard added={added} tripTitle={tripTitle} onClose={() => setAdded(null)} />}
      {!open && <p><button type="button" className="button" onClick={() => { setAdded(null); add.reset(); setOpen(true); }}>Add a person</button></p>}
      {open && (
        <form className="v2-people-row" aria-label="Add a person" onSubmit={submit}>
          <label>
            <span>Name</span>
            <input type="text" value={name} maxLength={80} required autoFocus onChange={(event) => setName(event.target.value)} />
          </label>
          <fieldset>
            <legend>Role</legend>
            <label><input type="radio" name="person-role" checked={role === "traveller"} onChange={() => setRole("traveller")} /> Traveller</label>{" "}
            {owner && <label><input type="radio" name="person-role" checked={role === "organizer"} onChange={() => setRole("organizer")} /> Organizer</label>}
          </fieldset>
          <fieldset>
            <legend>Age</legend>
            <label><input type="radio" name="person-age" checked={age === "adult"} onChange={() => setAge("adult")} /> Adult</label>{" "}
            <label><input type="radio" name="person-age" checked={age === "child"} onChange={() => setAge("child")} /> Child</label>
          </fieldset>
          {add.isError && <div className="notice" role="alert">{sentence(add.error, ADD_SENTENCES, "That did not work. Please try again.")}</div>}
          <span>
            <button type="submit" className="button" disabled={add.isPending || !name.trim()}>{add.isPending ? "Adding…" : "Add"}</button>{" "}
            <button type="button" className="button button-quiet" disabled={add.isPending} onClick={() => setOpen(false)}>Cancel</button>
          </span>
        </form>
      )}
    </div>
  );
}

/** "New link" for a traveller who has not joined: the unused link stops working (AC-22) and a fresh one is shown on a card. */
export function NewLink({ tripId, tripTitle, username, name }: { tripId: string; tripTitle: string; username: string; name: string }) {
  const queryClient = useQueryClient();
  const [added, setAdded] = useState<PersonAdded | null>(null);
  const make = useMutation({
    mutationFn: () => newPersonLink(tripId, username),
    onSuccess: async (result) => { setAdded(result); await queryClient.invalidateQueries({ queryKey: ["people", tripId] }); },
  });
  return (
    <>
      {!added && <button type="button" className="button button-quiet" aria-label={`New link for ${name}`} disabled={make.isPending} onClick={() => make.mutate()}>{make.isPending ? "Making a link…" : "New link"}</button>}
      {make.isError && <span className="notice" role="alert"> {sentence(make.error, ADD_SENTENCES, "Could not make a new link. Please try again.")}</span>}
      {added && <ShareCard added={added} tripTitle={tripTitle} onClose={() => setAdded(null)} />}
    </>
  );
}

/**
 * Remove, with a confirm step that says what it does. Removing ends the person's access (trip site, web chat, this dashboard's trip) and their link;
 * what they added to the trip stays. The label names the person so a row's button is told apart from the next one's.
 */
export function RemoveButton({ tripId, target, name, link }: { tripId: string; target: PersonTarget; name: string; link?: boolean }) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const remove = useMutation({
    mutationFn: () => removePerson(tripId, target),
    onSuccess: async () => {
      setAsking(false);
      await Promise.all([queryClient.invalidateQueries({ queryKey: ["people", tripId] }), queryClient.invalidateQueries({ queryKey: ["trip", tripId] })]);
    },
  });
  const label = link ? `Cancel link for ${name}` : `Remove ${name}`;
  return (
    <span className="v2-people-remove">
      {!asking
        ? <button type="button" className="button button-quiet" aria-label={label} onClick={() => { remove.reset(); setAsking(true); }}>{link ? "Cancel link" : "Remove"}</button>
        : (
          <span role="group" aria-label={`Confirm: ${label}`}>
            <span>
              {link
                ? `Cancel the link for ${name}? It stops working.`
                : `Remove ${name}? They will no longer be able to open the trip site, the web chat or this trip on the dashboard, and their link stops working. What they added to the trip stays. A removed person needs a new link to come back.`}
            </span>{" "}
            <button type="button" className="button" disabled={remove.isPending} onClick={() => remove.mutate()}>{link ? "Yes, cancel it" : "Yes, remove"}</button>{" "}
            <button type="button" className="button button-quiet" disabled={remove.isPending} onClick={() => setAsking(false)}>Keep</button>
          </span>
        )}
      {remove.isError && <span className="notice" role="alert"> {sentence(remove.error, REMOVE_SENTENCES, "Could not remove them. Please try again.")}</span>}
    </span>
  );
}

export const linkSentence = (expiresAt: string, state: "unused" | "expired") =>
  state === "expired" ? "Expired" : `Link not opened · ${daysLeft(expiresAt)} ${daysLeft(expiresAt) === 1 ? "day" : "days"} left`;
