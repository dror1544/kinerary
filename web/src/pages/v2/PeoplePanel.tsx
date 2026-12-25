import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  confirmManyWhatsAppPeople, confirmWhatsAppPerson, getPeople, getSelfLinks, getWhatsAppIdentityLinks, getWhatsAppPeople, releaseSelfLink, releaseWhatsAppIdentityLink, setWhatsAppPersonHidden,
  type People, type PeopleSite, type PeopleWhatsAppChat, type PersonRow, type SelfLink, type WhatsAppIdentityLink, type WhatsAppPeopleRow, type WhatsAppSuggestionBasis,
} from "../../api";
import { AddPerson, NewLink, RemoveButton, linkSentence } from "./PeopleActions";

/**
 * Who is on the trip (docs/specs/sprint-9/x-dashboard-people-and-status.md, P3): the trip's own traveller list, each person's use of the
 * trip site and their chats. The server says what is known and what is not; this page only words it. A state that is not known is "couldn't
 * check" or "unknown", never "no": absence of data is not an answer.
 */
export const PEOPLE_KEY = (tripId: string) => ["people", tripId];
export const SELF_LINKS_KEY = (tripId: string) => ["self-links", tripId];
export const WHATSAPP_PEOPLE_KEY = (tripId: string) => ["whatsapp-people", tripId];
export const WHATSAPP_LINKS_KEY = (tripId: string) => ["whatsapp-identity-links", tripId];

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
const shortDate = (at: string) => new Date(at).toLocaleDateString([], { day: "numeric", month: "short" });

/**
 * What the relay SAW of a person in the trip's WhatsApp group (x-whatsapp-identity-link): "In the chat · last seen 3 Dec" for a message or photo
 * that was seen, "Left the chat" when the bridge reported them leaving, nothing otherwise. It says what was seen, never "not in the chat": a person
 * nobody has heard from stays "Unknown".
 */
export function whatsappChatSentence(chat: PeopleWhatsAppChat | undefined, now: Date = new Date()): string | null {
  if (!chat || chat.state === "none") return null;
  if (chat.state === "left") return "Left the chat";
  if (!chat.at || Number.isNaN(Date.parse(chat.at))) return "In the chat";
  return sameDay(new Date(chat.at), now) ? "In the chat · last seen today" : `In the chat · last seen ${shortDate(chat.at)}`;
}
/** The tile's WhatsApp words: a private chat and/or what was seen in the group; "Unknown" only when there is nothing to say. */
export function whatsappWords(person: Pick<PersonRow, "whatsapp" | "whatsappChat">, now: Date = new Date()): string {
  const parts = [person.whatsapp === "connected" ? WHATSAPP_WORDS.connected : null, whatsappChatSentence(person.whatsappChat, now)].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" · ") : WHATSAPP_WORDS.unknown;
}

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

/** "Linked from the group · Release" for a WhatsApp link an organizer confirmed or the person made themselves (x-whatsapp-identity-link, AC-15). */
function WhatsAppLinkLine({ tripId, link }: { tripId: string; link: WhatsAppIdentityLink }) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const release = useMutation({
    mutationFn: () => releaseWhatsAppIdentityLink(tripId, link.id),
    onSuccess: async () => {
      setAsking(false);
      await Promise.all([queryClient.invalidateQueries({ queryKey: WHATSAPP_LINKS_KEY(tripId) }), queryClient.invalidateQueries({ queryKey: WHATSAPP_PEOPLE_KEY(tripId) }), queryClient.invalidateQueries({ queryKey: PEOPLE_KEY(tripId) })]);
    },
  });
  return (
    <span className="v2-people-selflink">
      {link.via === "organizer_confirmed" ? "WhatsApp confirmed by an organizer" : "WhatsApp linked by themselves"}
      {link.suspended && " · paused: marked \"Not a member\" on the photo senders page, so this link is not used (restore it there, or release it here)"} ·{" "}
      {!asking ? (
        <button type="button" className="button button-quiet" onClick={() => setAsking(true)}>Release</button>
      ) : (
        <span role="group" aria-label="Release this WhatsApp link">
          <span>Release this link? They can be linked again, but this WhatsApp number will not be asked again on this trip.</span>{" "}
          <button type="button" className="button button-quiet" disabled={release.isPending} onClick={() => release.mutate()}>Yes, release</button>{" "}
          <button type="button" className="button button-quiet" disabled={release.isPending} onClick={() => setAsking(false)}>Keep</button>
        </span>
      )}
      {release.isError && <span className="notice" role="alert"> Could not release it. Please try again.</span>}
    </span>
  );
}

const BASIS_WORDS: Record<WhatsAppSuggestionBasis, string> = {
  site_assignment: "you already chose this on the photo senders page",
  exact_name: "the same name",
  first_name: "a similar name",
};
const nameOf = (person: { name: string; nameEn: string | null }) => person.nameEn || person.name;

/**
 * "Who is who on WhatsApp" (x-whatsapp-identity-link, Behaviour 3): the senders the relay has seen in the trip's group that nobody has linked,
 * in one pass. Each row shows what WhatsApp called the sender (as plain text, never acted on), when they were seen, at most ONE suggestion
 * and why, and a picker. A suggestion only pre-selects the picker: nothing is linked until an organizer presses Confirm. "Confirm all"
 * lists every pair first and covers only the same-name and already-chosen ones. The section is absent when the server answers 404.
 */
function WhatsAppPeopleSection({ tripId }: { tripId: string }) {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: WHATSAPP_PEOPLE_KEY(tripId), queryFn: () => getWhatsAppPeople(tripId).catch(() => null), retry: false });
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [confirmingAll, setConfirmingAll] = useState(false);
  const refresh = () => Promise.all([queryClient.invalidateQueries({ queryKey: WHATSAPP_PEOPLE_KEY(tripId) }), queryClient.invalidateQueries({ queryKey: WHATSAPP_LINKS_KEY(tripId) }), queryClient.invalidateQueries({ queryKey: PEOPLE_KEY(tripId) })]);
  const confirm = useMutation({ mutationFn: (input: { rowId: string; username: string }) => confirmWhatsAppPerson(tripId, input.rowId, input.username), onSuccess: refresh });
  const hide = useMutation({ mutationFn: (input: { rowId: string; hidden: boolean }) => setWhatsAppPersonHidden(tripId, input.rowId, input.hidden), onSuccess: refresh });
  const all = useMutation({
    mutationFn: (pairs: Array<{ rowId: string; username: string }>) => confirmManyWhatsAppPeople(tripId, pairs),
    onSuccess: async () => { setConfirmingAll(false); await refresh(); },
  });
  const data = query.data;
  if (!data || (data.rows.length === 0 && data.hidden.length === 0)) return null;
  const now = new Date();
  const chosen = (row: WhatsAppPeopleRow) => picks[row.id] ?? row.suggestion?.username ?? "";
  const bulk = data.rows.filter((row) => row.suggestion && row.suggestion.basis !== "first_name" && !row.contested);
  const pairs = bulk.map((row) => ({ rowId: row.id, username: row.suggestion!.username }));
  return (
    <section className="v2-people-whatsapp" aria-label="Who is who on WhatsApp">
      <h3 className="v2-people-heading">Who is who on WhatsApp</h3>
      <p className="subtle">
        These people have written in the trip's WhatsApp group and nobody has said who they are yet. A suggestion is only a suggestion: nothing is linked until you press Confirm.
        {!data.siteRead && " The trip site's earlier photo senders can't be read yet, so this shows only what was seen from now on."}
        {!data.rosterRead && " The trip's list of travellers can't be read right now, so nobody can be linked yet."}
      </p>
      {bulk.length > 0 && !confirmingAll && (
        <p><button type="button" className="button" onClick={() => setConfirmingAll(true)}>{`Confirm all ${bulk.length}`}</button></p>
      )}
      {confirmingAll && (
        <div role="dialog" aria-label="Confirm all" className="v2-people-confirm-all">
          <p><strong>Link these {bulk.length}?</strong> Each one is only linked if it is still the same match when you confirm.</p>
          <ul>
            {bulk.map((row) => <li key={row.id}>{row.displayName ?? "A sender"} → {nameOf(row.suggestion!)}</li>)}
          </ul>
          <button type="button" className="button" disabled={all.isPending} onClick={() => all.mutate(pairs)}>{`Link these ${bulk.length}`}</button>{" "}
          <button type="button" className="button button-quiet" disabled={all.isPending} onClick={() => setConfirmingAll(false)}>Cancel</button>
          {all.isError && <span className="notice" role="alert"> Could not link them. Please try again.</span>}
        </div>
      )}
      {all.data && all.data.refused.length > 0 && (
        <p className="notice" role="status">{`${all.data.applied.length} linked. ${all.data.refused.length} were left for you to pick by hand (the match had changed or was not certain).`}</p>
      )}
      <ul className="v2-people-list" aria-label="Senders waiting">
        {data.rows.map((row) => (
          <li key={row.id} className="v2-people-row">
            <strong>{row.displayName ?? "A sender with no name"}</strong>
            <span>{row.state === "left" ? "Left the chat" : `Last seen ${shortDate(row.lastSeen)}`}{row.lastPhoto ? ` · last photo ${shortDate(row.lastPhoto)}` : ""}{row.photoCount ? ` · ${plural(row.photoCount, "photo", "photos")}` : ""}</span>
            {row.suggestion && <span>{`Maybe ${nameOf(row.suggestion)} (${BASIS_WORDS[row.suggestion.basis]})`}{row.contested ? " · another sender matches the same name, so please choose by hand" : ""}</span>}
            <label>
              <span className="subtle">Who is this? </span>
              <select aria-label={`Who is ${row.displayName ?? "this sender"}?`} value={chosen(row)} onChange={(event) => setPicks((current) => ({ ...current, [row.id]: event.target.value }))}>
                <option value="">Pick a traveller…</option>
                {data.travellers.map((traveller) => <option key={traveller.username} value={traveller.username}>{nameOf(traveller)}</option>)}
              </select>
            </label>{" "}
            <button type="button" className="button" disabled={!chosen(row) || confirm.isPending} onClick={() => confirm.mutate({ rowId: row.id, username: chosen(row) })}>Confirm</button>{" "}
            <button type="button" className="button button-quiet" disabled={hide.isPending} onClick={() => hide.mutate({ rowId: row.id, hidden: true })}>Not a member</button>
          </li>
        ))}
      </ul>
      {(confirm.isError || hide.isError) && <p className="notice" role="alert">That did not work. Someone else may have just taken that name, or the trip site could not be reached. Please look again.</p>}
      {data.hidden.length > 0 && (
        <details>
          <summary>{`Hidden (${data.hidden.length})`}</summary>
          <ul className="v2-people-list" aria-label="Hidden senders">
            {data.hidden.map((row) => (
              <li key={row.id} className="v2-people-row">
                <span>{`Not a member · last seen ${shortDate(row.lastSeen)}`}</span>{" "}
                <button type="button" className="button button-quiet" disabled={hide.isPending} onClick={() => hide.mutate({ rowId: row.id, hidden: false })}>Show again</button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** `owner`: the trip's main organizer, who alone can add an organizer. The server decides; this only leaves the choice off the form for anyone else. */
export function PeoplePanel({ tripId, owner = false, tripTitle = "the trip" }: { tripId: string; owner?: boolean; tripTitle?: string }) {
  const query = useQuery({ queryKey: PEOPLE_KEY(tripId), queryFn: () => getPeople(tripId), retry: false });
  // A 404 (the switch is off, or this viewer may not see it), an older control plane or a failure all read as "no self-made links".
  const selfLinks = useQuery({ queryKey: SELF_LINKS_KEY(tripId), queryFn: () => getSelfLinks(tripId).catch(() => [] as SelfLink[]), retry: false });
  const linkOf = new Map((selfLinks.data ?? []).map((link) => [link.username, link]));
  // The same for WhatsApp (x-whatsapp-identity-link): links made from the group, with Release. A 404 reads as "none".
  const whatsappLinks = useQuery({ queryKey: WHATSAPP_LINKS_KEY(tripId), queryFn: () => getWhatsAppIdentityLinks(tripId).catch(() => [] as WhatsAppIdentityLink[]), retry: false });
  const whatsappLinkOf = new Map((whatsappLinks.data ?? []).map((link) => [link.username, link]));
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
      {people.source === "site" && <AddPerson tripId={tripId} tripTitle={tripTitle} owner={owner} />}
      {people.source === "accounts" && (
        <p className="subtle">These are the people who made a login here. The trip's own list of travellers can't be read yet, so this is not the headcount.</p>
      )}
      {people.source === "site" && (
        <ul className="v2-people-list" aria-label="Travellers">
          {people.people.map((person) => (
            <li key={person.username} className="v2-people-row">
              <strong>{person.name}{person.role === "organizer" ? " · organizer" : ""}</strong>
              <span>{siteSentence(person.site, now)}</span>
              {person.role === "member" && (
                <span className="v2-people-actions">
                  {person.joined !== true && person.site.state !== "seen" && <NewLink tripId={tripId} tripTitle={tripTitle} username={person.username} name={person.name} />}{" "}
                  <RemoveButton tripId={tripId} target={{ kind: "traveller", username: person.username }} name={person.name} />
                </span>
              )}
              <span>Telegram: {TELEGRAM_WORDS[person.telegram]}</span>
              {linkOf.has(person.username) && <SelfLinkLine tripId={tripId} link={linkOf.get(person.username)!} />}
              <span>WhatsApp: {whatsappWords(person, now)}</span>
              {whatsappLinkOf.has(person.username) && <WhatsAppLinkLine tripId={tripId} link={whatsappLinkOf.get(person.username)!} />}
            </li>
          ))}
        </ul>
      )}
      {people.source === "site" && people.people.length === 0 && <p className="subtle">No travellers are listed on the trip yet.</p>}
      {people.source === "site" && <WhatsAppPeopleSection tripId={tripId} />}
      {people.accounts.length > 0 && (
        <>
          <h3 className="v2-people-heading">{people.source === "site" ? "Logins not on the trip's list (not counted)" : "People with a login"}</h3>
          <ul className="v2-people-list" aria-label="Logins">
            {people.accounts.map((account, index) => (
              <li key={`${account.name}-${index}`} className="v2-people-row">
                <strong>{account.name}{account.role === "owner" ? " · owner" : account.role === "organizer" ? " · organizer" : ""}</strong>
                <span>{siteSentence(account.site, now)}</span>
                {account.id && account.removable && <RemoveButton tripId={tripId} target={{ kind: "membership", id: account.id }} name={account.name} />}
              </li>
            ))}
          </ul>
        </>
      )}
      {(people.team?.length ?? 0) === 0 && people.organizers.length > 0 && <p className="subtle">Also organizing, not counted: {people.organizers.map((organizer) => organizer.name).join(", ")}.</p>}
      {((people.team?.length ?? 0) > 0 || (people.invites?.length ?? 0) > 0) && (
        <>
          <h3 className="v2-people-heading">Other organizers</h3>
          <ul className="v2-people-list" aria-label="Organizers">
            {(people.team ?? []).map((member) => (
              <li key={member.id} className="v2-people-row">
                <strong>{member.name}</strong>
                <span>{member.kind === "co_organizer" ? "Organizer, with the dashboard" : member.kind === "secondary" ? "Organizer, from Telegram" : "Organizer, joined with a link"}</span>
                {member.removable && <RemoveButton tripId={tripId} target={{ kind: "membership", id: member.id }} name={member.name} />}
              </li>
            ))}
            {(people.invites ?? []).map((invite) => (
              <li key={invite.id} className="v2-people-row">
                <strong>{invite.name}</strong>
                <span>Organizer · {linkSentence(invite.expiresAt, invite.state)}</span>
                {owner && <RemoveButton tripId={tripId} target={{ kind: "invite", id: invite.id }} name={invite.name} link />}
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="subtle">{asOfSentence(people.asOf)}</p>
    </section>
  );
}
