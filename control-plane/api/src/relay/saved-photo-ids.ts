/**
 * The album id the site gave a group photo, remembered against the chat and the platform's message id.
 *
 * Why it is its own memory and not a field of `HeldPhotos`: a held photo is kept for the half hour "save the last photos" can reach and
 * is dropped when it is saved over, evicted or never held (a photo posted before the relay saw the chat). A member who REPLIES to a photo
 * is asking about that one message, up to the media's own hour later, and the companion has to be told the id the album already has for
 * it - otherwise it uploads the picture a second time (the 2026-12-04 incident). The same properties as the other media memory:
 *
 *   - **In memory.** A relay restart forgets it; the reply is then told there is no id yet, never a guessed one.
 *   - **The media's hour** (`MEDIA_TTL_MS`), counted from when the site answered.
 *   - **Bounded.** A count per chat and a count of chats; the oldest go first.
 *   - **Scoped.** Keyed by chat and message, and the trip it was saved for is kept and compared at lookup: an id is never handed to
 *     another chat or to a chat that has since moved to another trip.
 *
 * It holds ids and message references only: no bytes, no name, no number.
 */
import { MEDIA_TTL_MS } from "./media-store.js";

export const SAVED_PHOTO_IDS_PER_CHAT = 200;
export const SAVED_PHOTO_CHATS_MAX = 500;
/** Guest photos remembered per sender (the site's credit route takes at most 50), and senders remembered. */
export const GUEST_PHOTOS_PER_SENDER = 50;
export const GUEST_SENDERS_MAX = 500;

interface Entry {
  tripId: string;
  photoId: string;
  at: number;
}

export class SavedPhotoIds {
  private readonly chats = new Map<string, Map<string, Entry>>();
  /**
   * GUEST photos by trip and sender (x-telegram-identity-link): the album ids of photos the site filed under "a guest" for a Telegram
   * sender nobody had named yet, so that when they say who they are the photos they sent in the media's last hour can be credited to them.
   * In memory, bounded, the media's hour, and read ONLY by the identity link. It holds the sender's id in memory for that hour and never
   * logs it. A restart forgets it: older photos stay as they were.
   */
  private readonly guests = new Map<string, Array<{ photoId: string; at: number }>>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The site has this message's photo under `photoId` (saved now, or already there: a duplicate answer carries the existing id). */
  note(chatId: string, messageId: string, tripId: string, photoId: string): void {
    const chat = this.chats.get(chatId) ?? new Map<string, Entry>();
    chat.delete(messageId);
    chat.set(messageId, { tripId, photoId, at: this.now() });
    while (chat.size > SAVED_PHOTO_IDS_PER_CHAT) {
      const oldest = chat.keys().next();
      if (oldest.done) break;
      chat.delete(oldest.value);
    }
    // Most recently used chat last, so the least recent is the one dropped.
    this.chats.delete(chatId);
    this.chats.set(chatId, chat);
    while (this.chats.size > SAVED_PHOTO_CHATS_MAX) {
      const oldest = this.chats.keys().next();
      if (oldest.done) break;
      this.chats.delete(oldest.value);
    }
  }

  /** The id for this message in this chat for this trip, or null: never saved, another trip's, or past the media's hour. */
  find(chatId: string, messageId: string, tripId: string): string | null {
    const entry = this.chats.get(chatId)?.get(messageId);
    if (!entry || entry.tripId !== tripId) return null;
    if (this.now() - entry.at > MEDIA_TTL_MS) return null;
    return entry.photoId;
  }

  /** A photo the site filed as a guest's, sent by this Telegram sender. */
  noteGuest(tripId: string, senderId: string, photoId: string): void {
    const key = `${tripId}\u0000${senderId}`;
    const list = (this.guests.get(key) ?? []).filter((entry) => entry.photoId !== photoId);
    list.push({ photoId, at: this.now() });
    while (list.length > GUEST_PHOTOS_PER_SENDER) list.shift();
    this.guests.delete(key);
    this.guests.set(key, list);
    while (this.guests.size > GUEST_SENDERS_MAX) {
      const oldest = this.guests.keys().next();
      if (oldest.done) break;
      this.guests.delete(oldest.value);
    }
  }

  /** The guest photos this sender sent for this trip that are still inside the media's hour, newest last. */
  guestPhotosOf(tripId: string, senderId: string): string[] {
    const list = this.guests.get(`${tripId}\u0000${senderId}`) ?? [];
    return list.filter((entry) => this.now() - entry.at <= MEDIA_TTL_MS).map((entry) => entry.photoId);
  }

  /** The group moved to another trip: its photos are not the new trip's. */
  clearChat(chatId: string): void {
    this.chats.delete(chatId);
  }
}
