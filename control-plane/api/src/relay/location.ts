/**
 * A shared pin, as the one line of text the companion is handed. Telegram and WhatsApp both end here, so the
 * companion reads the same sentence whichever app the person used.
 *
 * The line says where the person is and that they sent it on purpose; what to do with it is the companion's
 * (nearby places, the way to the next stop, or an answer to whatever they type next). It is for that
 * person alone: the coordinates are never repeated to anyone else.
 */
export interface SharedLocation {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
  /** A live location starts as a pin too; following it as it moves is a later step. */
  live?: boolean;
}

const fixed = (n: number): string => n.toFixed(5);

/**
 * The shape `formatLocationText` produces, as one line: relay text, which the sender-line defusing (stay-silent.ts `defuseMemberLines`)
 * keeps as it is. Matched whole - the fixed head, one line of label and coordinates, the fixed tail - so a typed line that only starts
 * like it, or smuggles a second line after it, is not exempt and is defused like any other words. A forged one that DOES match exactly is
 * still a line that says where the sender is, and carries no authority over who wrote a moment.
 */
export const RELAY_LOCATION_LINE =
  /^\[Shared (?:a location|a live location \(its current position\)): [^\n\r]*\. This is where the sender is: use it for what they ask next, or suggest what is useful nearby\.\]$/;

export function formatLocationText(location: SharedLocation): string {
  const label = [location.name, location.address].filter((part): part is string => Boolean(part && part.trim())).join(", ");
  const where = `${fixed(location.latitude)}, ${fixed(location.longitude)}`;
  const kind = location.live ? "a live location (its current position)" : "a location";
  return `[Shared ${kind}: ${label ? `${label} (${where})` : where}. This is where the sender is: use it for what they ask next, or suggest what is useful nearby.]`;
}
