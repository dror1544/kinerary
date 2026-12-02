/**
 * Downloads a photo posted in a trip's WhatsApp group, for the album (trip-moments.ts).
 *
 * The photo's reference is its message id in a chat the relay knows only by its alias, so the real address is read from the chat's
 * OPEN binding for this trip: a chat whose binding has closed since is not fetched, and neither is one that belongs to another trip.
 * Null on every failure, as the saver treats null: it retries inside the media's lifetime and then lets the photo go.
 */
import type { WhatsAppClient } from "./client.js";
import { whatsappAddressOf } from "./bindings.js";

type Queryable = Parameters<typeof whatsappAddressOf>[0];

export async function fetchWhatsAppPhoto(
  db: Queryable,
  client: WhatsAppClient,
  job: { tripId: string; chatId: string },
  messageId: string,
  maxBytes: number,
): Promise<{ bytes: Buffer; mime?: string } | null> {
  const address = await whatsappAddressOf(db, job.chatId, job.tripId);
  if (!address) return null;
  const fetched = await client.fetchMedia(address, messageId, { maxBytes });
  return fetched.ok ? { bytes: fetched.value.bytes, mime: fetched.value.mime } : null;
}
