import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, Copy } from "lucide-react";
import { COVER_NOT_FOUND, getTripCover, getTripCoverSource, publicCoverSource } from "../../api";

/**
 * The trip header's cover photo and address (docs/specs/sprint-9/x-dashboard-user-pages.md, S2, D6).
 *
 * The cover is a blob the portal route streams (`GET /v1/trips/:id/cover`); the page turns it into an object URL for the header's
 * image and lets the URL go when the page does. Every failure (no hero, an older site, an outage, a type the page does not show,
 * an image the browser cannot decode) is the same quiet answer, `null`: the header is today's plain band, with no broken image and
 * no error text. The route answers 404 while the trip's switch is off, but this hook is only mounted by the new page, so with the
 * switch off nothing is requested at all.
 */
export type CoverImage = { url: string; focalX: number; focalY: number };

/** The site's own default focal point (the trip site's hero, with none set), for a photo whose focal point nobody chose. */
const DEFAULT_FOCAL = { focalX: 0.5, focalY: 0.45 };

/**
 * S2b: with no UPLOADED hero (the cover route answered 404), the header falls back to the photo the trip site itself shows
 * (an https address in the trip's config). The control plane only says WHICH address; this browser loads it as a plain `<img>`
 * (no referrer, async decode, no credentials of ours), and a photo that does not load is the plain band again. The address is asked
 * for only once the cover has answered 404 (not while it is pending, and not after a 500 or a dropped connection), so an uploaded
 * hero always wins without a flash.
 */
export function useTripCover(tripId: string, enabled: boolean): { image: CoverImage | null; drop: () => void } {
  const cover = useQuery({ queryKey: ["trip-cover", tripId], queryFn: () => getTripCover(tripId), retry: false, staleTime: 300_000, enabled });
  // Only the portal's own "no cover" (404) opens the fallback: a 500, a dropped connection or a non-image answer is no cover and no ask.
  const coverMissing = cover.isError && cover.error instanceof Error && cover.error.message === COVER_NOT_FOUND;
  const source = useQuery({
    queryKey: ["trip-cover-source", tripId], queryFn: () => getTripCoverSource(tripId), retry: false, staleTime: 300_000,
    enabled: enabled && coverMissing,
  });
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (!cover.data || typeof URL.createObjectURL !== "function") { setUrl(null); return undefined; }
    const made = URL.createObjectURL(cover.data.blob);
    setUrl(made);
    return () => { setUrl(null); URL.revokeObjectURL(made); };
  }, [cover.data]);
  // The address is the last wall again here, whatever the query handed over: only a plain public https address is ever a `src`.
  const external = !cover.data && coverMissing ? publicCoverSource(source.data) : null;
  // `drop` is the image's own onError: a picture the browser cannot decode (or an address that does not load) is no cover. An object
  // URL is let go; an address is not ours to revoke.
  const drop = () => {
    if (external) { setFailed(external); return; }
    setFailed(url);
    if (url) URL.revokeObjectURL(url);
  };
  if (cover.data && url && failed !== url) return { image: { url, focalX: cover.data.focalX, focalY: cover.data.focalY }, drop };
  if (external && failed !== external) return { image: { url: external, ...DEFAULT_FOCAL }, drop };
  return { image: null, drop };
}

/**
 * The address to show: ONLY a plain public https origin (`https://<name with a dot>`): no port, path, query, credentials, IP
 * address or single-label name. The server's own check (portal.ts `isPublicHost`, which also refuses names under private-network
 * suffixes such as .lan and .local) is the first wall; this is the second, so that an internal upstream URL,
 * a LAN origin or a gateway path can never be drawn, whatever reaches the page.
 */
export function publicAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== "/" || (value !== parsed.origin && value !== `${parsed.origin}/`)) return null;
  const host = parsed.hostname;
  if (!host.includes(".") || host.includes(":") || /^[0-9.]+$/.test(host) || /\.[0-9]+$/.test(host) || host === "localhost" || host.endsWith(".localhost")) return null;
  return parsed.origin;
}

/** The address with a Copy button. The button's label is what a screen reader says; the visible words come and go with the result. */
export function TripAddress({ address }: { address: string }) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!result) return undefined;
    const timer = setTimeout(() => setResult(null), 2500);
    return () => clearTimeout(timer);
  }, [result]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setResult("copied");
    } catch { setResult("failed"); }
  };
  return (
    <div className="v2-trip-address">
      <span className="v2-trip-address-text">{address}</span>
      <button type="button" className="v2-copy" aria-label="Copy the trip site address" onClick={copy}>
        {result === "copied" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        {result === "copied" ? "Copied" : result === "failed" ? "Couldn't copy" : "Copy"}
      </button>
      {/* The button's name is fixed (the address it copies); the result is said here for a screen reader. */}
      <span className="v2-visually-hidden" role="status">{result === "copied" ? "Address copied" : result === "failed" ? "Could not copy the address" : ""}</span>
    </div>
  );
}
