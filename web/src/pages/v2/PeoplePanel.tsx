import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getPeople, getSelfLinks, releaseSelfLink, type People, type PeopleSite, type PersonRow, type SelfLink } from "../../api";

/**
 * Who is on the trip (docs/specs/sprint-9/x-dashboard-people-and-status.md, P3): the trip's own traveller list, each person's use of the
 * trip site and their chats. The server says what is known and what is not; this page only words it. A state that is not known is "couldn't
 * check" or "unknown", never "no": absence of data is not an answer.
 */
export const PEOPLE_KEY = (tripId: string) => ["people", tripId];
export const SELF_LINKS_KEY = (tripId: string) => ["self-links", tripId];

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** The tile's one line. The trip's own list is the headcount; the account-based fallback is called what it is. */
export function peopleTileLine(people: People): string {
  if (people.source === "accounts") return `${plural(people.count, "person", "people")} with a login`;
  return [plural(people.count, "person", "people"), `${people.onSite} on the site`, `${people.inChats ?? 0} in the chats`].join(" · ");
}

/** "On the site today", "On the site on 3 Dec", "Invited, not opened yet", "Hasn't logged in yet" (never "never": it is only what we saw). */
export function siteSentence(site: PeopleSite, now: Date = new Date()): string {
  if (site.state === "seen" && site.at && !Number.isNaN(Date.parse(site.at))) {
    const at = new Date(site.at);
    return sameDay(at, now) ? "On the site today" : `On the site on ${at.toLocaleDateString([], { day: "numeric", month: "short" })}`;
  }
  if (site.state === "invited") return "Invited, not opened yet";
  return "Hasn't logged in yet";
}

const TELEGRAM_WORDS: Record<PersonRow["telegram"], string> = {
  in_group: "In the group", not_in_group: "Not in the group", not_linked: "Not linked", unknown: "Couldn't check", no_group: "No group connected",
};
const WHATSAPP_WORDS: Record<PersonRow["whatsapp"], string> = { connected: "Connected privately", unknown: "Unknown" };

/** "As of 14:05": when the control plane looked, in the viewer's own clock. Telegram answers are kept up to ten minutes. */
function asOfSentence(asOf: string): string {
  return Number.isNaN(Date.parse(asOf)) ? "" : `As of ${new Date(asOf).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. Chat answers can be up to ten minutes old.`;
}

/**
 * "Linked by themselves · Release" (x-telegram-identity-link, D6): a traveller whose Telegram the person linked from the group is marked as
 * such, with the control that undoes it. Only the first name and handle the server sends are shown. Releasing asks first, says what it does,
 * and tells the truth if it could not be done.
 */
function SelfLinkLine({ tripId, link }: { tripId: string; link: SelfLink }) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const release = useMutation({
    mutationFn: () => releaseSelfLink(tripId, link.id),
    onSuccess: async () => {
      setAsking(false);
      await Promise.all([queryClient.invalidateQueries({ queryKey: SELF_LINKS_KEY(tripId) }), queryClient.invalidateQueries({ queryKey: PEOPLE_KEY(tripId) })]);
    },
  });
  const who = [link.telegramFirstName, link.telegramUsername ? `@${link.telegramUsername}` : null].filter(Boolean).join(" ");
  return (
    <span className="v2-people-selflink">
      Linked by themselves{who ? ` (${who})` : ""} ·{" "}
      {!asking ? (
        <button type="button" className="button button-quiet" onClick={() => setAsking(true)}>Release</button>
      ) : (
        <span role="group" aria-label="Release this link">
          <span>Release this link? They can be linked again, but this Telegram account will not be asked again on this trip.</span>{" "}
          <button type="button" className="button button-quiet" disabled={release.isPending} onClick={() => release.mutate()}>Yes, release</button>{" "}
          <button type="button" className="button button-quiet" disabled={release.isPending} onClick={() => setAsking(false)}>Keep</button>
        </span>
      )}
      {release.isError && <span className="notice" role="alert"> Could not release it. Please try again.</span>}
    </span>
  );
}

export function PeoplePanel({ tripId }: { tripId: string }) {
  const query = useQuery({ queryKey: PEOPLE_KEY(tripId), queryFn: () => getPeople(tripId), retry: false });
  // A 404 (the switch is off, or this viewer may not see it), an older control plane or a failure all read as "no self-made links".
  const selfLinks = useQuery({ queryKey: SELF_LINKS_KEY(tripId), queryFn: () => getSelfLinks(tripId).catch(() => [] as SelfLink[]), retry: false });
  const linkOf = new Map((selfLinks.data ?? []).map((link) => [link.username, link]));
  const people = query.data;
  if (!people) {
    return query.isError
      ? (
        <div className="v2-people">
          <div className="notice" role="alert">We could not load who is on the trip. Please try again.</div>
          <button type="button" className="button button-quiet" onClick={() => void query.refetch()}>Try again</button>
        </div>
      )
      : <p className="subtle" role="status">Loading…</p>;
  }
  const now = new Date();
  return (
    <section className="v2-people" aria-label="Who is on the trip">
      <p><strong>{peopleTileLine(people)}</strong></p>
      {people.source === "accounts" && (
        <p className="subtle">These are the people who made a login here. The trip's own list of travellers can't be read yet, so this is not the headcount.</p>
      )}
      {people.source === "site" && (
        <ul className="v2-people-list" aria-label="Travellers">
          {people.people.map((person) => (
            <li key={person.username} className="v2-people-row">
              <strong>{person.name}{person.role === "organizer" ? " · organizer" : ""}</strong>
              <span>{siteSentence(person.site, now)}</span>
              <span>Telegram: {TELEGRAM_WORDS[person.telegram]}</span>
              {linkOf.has(person.username) && <SelfLinkLine tripId={tripId} link={linkOf.get(person.username)!} />}
              <span>WhatsApp: {WHATSAPP_WORDS[person.whatsapp]}</span>
            </li>
          ))}
        </ul>
      )}
      {people.source === "site" && people.people.length === 0 && <p className="subtle">No travellers are listed on the trip yet.</p>}
      {people.accounts.length > 0 && (
        <>
          <h3 className="v2-people-heading">{people.source === "site" ? "Logins not on the trip's list (not counted)" : "People with a login"}</h3>
          <ul className="v2-people-list" aria-label="Logins">
            {people.accounts.map((account, index) => (
              <li key={`${account.name}-${index}`} className="v2-people-row">
                <strong>{account.name}{account.role === "owner" ? " · owner" : account.role === "organizer" ? " · organizer" : ""}</strong>
                <span>{siteSentence(account.site, now)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {people.organizers.length > 0 && <p className="subtle">Also organizing, not counted: {people.organizers.map((organizer) => organizer.name).join(", ")}.</p>}
      <p className="subtle">{asOfSentence(people.asOf)}</p>
    </section>
  );
}
