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

interface Entry {
  tripId: string;
  photoId: string;
  at: number;
}

export class SavedPhotoIds {
  private readonly chats = new Map<string, Map<string, Entry>>();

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

  /** The group moved to another trip: its photos are not the new trip's. */
  clearChat(chatId: string): void {
    this.chats.delete(chatId);
  }
}
