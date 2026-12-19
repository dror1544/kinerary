import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import {
  ApiError, GOOGLE_PHOTOS_START_PATH, connectImmich, disconnectPhotoConnection, getMe, getPhotoConnections, setDefaultPhotoConnection,
  testPhotoConnection, type PhotoConnection, type PhotoConnectionList,
} from "../api";
import { navigateTo } from "../browser-navigation";
import { Hint, useInPanel } from "../components/SidePanel";
import { formatDay } from "./dates";

export const PHOTO_CONNECTIONS_KEY = ["photo-connections"];
const QUERY_KEY = PHOTO_CONNECTIONS_KEY;
const NOT_CONFIGURED = "photo_library_not_configured";
/** The permission the server checks a key for first (control-plane/api/src/photo-library.ts), named when the answer names none. */
const CHECKED_PERMISSION = "album.read";
/**
 * Every Immich permission the control plane's calls need (control-plane/api/src/photo-library.ts): upload and update an asset
 * (POST and PUT /api/assets), read and create albums (GET and POST /api/albums), add to an album (PUT /api/albums/:id/assets),
 * and read and create shared links (GET and POST /api/shared-links). Nothing here deletes or changes anything Kinerary did not make.
 */
const IMMICH_PERMISSIONS = ["asset.upload", "asset.update", "album.read", "album.create", "albumAsset.create", "sharedLink.read", "sharedLink.create"] as const;

/**
 * One plain sentence per answer, for a traveller rather than an operator. The server's own `message` is never shown: a
 * code it sends that is not here gets the general sentence. `field` says which address was refused; `permission` which
 * permission a key lacks (api.ts checks both for shape before they get here).
 */
function sentenceFor(code: string, detail: { permission?: string; field?: string } = {}): string {
  switch (code) {
    case "invalid_address":
      return detail.field === "publicUrl"
        ? "Enter the public address in full, starting with https://, or leave it empty."
        : "Enter the full address, starting with https:// (for example https://photos.example.com).";
    case "address_not_allowed": return "This address is on a private network this service cannot reach. Use the address Immich has on the internet.";
    case "not_immich": return "There is no Immich at this address. Use the address you open Immich at in your browser.";
    case "unreachable": return "Immich could not be reached at this address. Check that it is online, then try again.";
    case "timeout": return "Immich took too long to answer. Try again in a minute.";
    case "response_too_large": return "The server at this address answered with more than Immich sends. Check the address.";
    case "redirect_refused": return "This address sends visitors on to another address. Enter the address Immich itself opens at.";
    case "invalid_key": return "Immich did not accept this key. Make a new key in Immich and paste it here.";
    case "key_lacks_permission": {
      const permission = detail.permission || CHECKED_PERMISSION;
      return `This key is missing the permission ${permission}. Make a new key in Immich with ${permission} allowed and paste it here.`;
    }
    case "invalid_request": return "Paste the API key Immich gave you.";
    case "NOT_FOUND": return "This connection is no longer there. The list has been refreshed.";
    case "credential_unreadable": case "credential_key_invalid": case "credential_key_unresolved": case "credential_key_rotated":
      return "Kinerary can no longer read the key it kept for this library. Reconnect it with a new key.";
    case "no_public_address": return "Kinerary cannot make a share link for an album because no public address is set. Reconnect and add the public address.";
    case "key_lacks_share_permission": return "The key cannot make share links. Make a new key in Immich that allows creating shared links, then reconnect.";
    case "not_supported": return "This library cannot be tested yet.";
    case "ACCOUNT_SIGN_IN_REQUIRED": return "Sign in with your password to do this.";
    case "RATE_LIMITED": return "Too many requests. Please wait a minute and try again.";
    default: return "Something went wrong. Please try again.";
  }
}

/**
 * What the server's redirect back from Google says (`/trips?photo=google_connected` or `?photo=google_error&code=<code>`).
 * Only the two exact `photo` values are read; the `code` is looked up here and never shown, so a code that is not in this table
 * (or one somebody typed into the address bar) gets the general sentence.
 */
type GoogleReturn = { kind: "connected" | "error"; text: string };
function googleErrorSentence(code: string): string {
  switch (code) {
    case "access_denied":
    case "google_denied": return "You did not allow Kinerary to use Google Photos, so nothing was connected. You can try again whenever you like.";
    case "state_invalid": return "That Google sign-in expired or was already used. Start again from Connect Google Photos.";
    case "google_refused":
    case "code_rejected":
    case "exchange_failed":
    case "token_exchange_failed": return "Google did not finish connecting. Please try again.";
    case "no_refresh_token": return "Google did not give Kinerary lasting access. Try again and allow everything it asks for.";
    case "scope_missing": return "Kinerary needs all three permissions it asked for. Try again and leave them all ticked.";
    case "not_signed_in": return "Sign in first, then try connecting Google Photos again.";
    case "not_configured":
    case "google_not_configured": return "Google Photos is not set up on this site yet.";
    case "rate_limited": return "Too many attempts. Please wait a minute and try again.";
    default: return "Google Photos could not be connected. Please try again.";
  }
}
export function readGoogleReturn(search: string): GoogleReturn | null {
  const params = new URLSearchParams(search);
  const photo = params.get("photo");
  if (photo === "google_connected") return { kind: "connected", text: "Google Photos is connected. Kinerary will add each trip's photos to an album it makes there." };
  if (photo === "google_error") return { kind: "error", text: googleErrorSentence(params.get("code") ?? "") };
  return null;
}
/**
 * The same query string without what the return carried, every other parameter kept. Besides `photo` and `code`, the names an
 * OAuth return itself uses (`state`, `error`, `scope`) go too: the server's redirect carries none of them, but a URL this page
 * keeps (history, a bookmark, a shared address) must never hold one.
 */
function withoutGoogleReturn(search: string): string {
  const params = new URLSearchParams(search);
  for (const name of ["photo", "code", "state", "error", "scope"]) params.delete(name);
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}

const sentenceOf = (error: unknown) => error instanceof ApiError ? sentenceFor(error.code, error.detail) : sentenceFor("");
const notConfigured = (error: unknown) => error instanceof ApiError && error.code === NOT_CONFIGURED;
const serviceName = (connection: PhotoConnection) => connection.service === "immich" ? "Immich" : "Google Photos";

type PhotoService = PhotoConnection["service"];

/**
 * The service's own mark in its own colours, as Telegram and WhatsApp get theirs (chat-service.tsx, #690). Simplified
 * pinwheels in each service's palette, not the trademark artwork: Immich's five petals, Google Photos' four.
 */
export function PhotoServiceMark({ service, size = 22 }: { service: PhotoService; size?: number }) {
  const petals = service === "immich"
    ? ["#fa2921", "#ed79b5", "#ffb400", "#1e83f7", "#18c249"]
    : ["#ea4335", "#4285f4", "#34a853", "#fbbc04"];
  return (
    <svg className={`photo-mark photo-mark-${service}`} viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" focusable="false">
      {petals.map((fill, index) => (
        <ellipse key={fill} cx="12" cy="6.2" rx="3.6" ry="5.2" fill={fill} fillOpacity="0.92" transform={`rotate(${(360 / petals.length) * index} 12 12)`} />
      ))}
    </svg>
  );
}

/**
 * "Photo library" on the dashboard, for the signed-in account (#699, docs/specs/sprint-9/699-user-photo-library.md):
 * connect Immich, see each connection's state, test it, choose the default and disconnect. The account's own; a session a
 * Telegram link minted is told to sign in with its password and asks the server nothing, and the Mini App does not show it.
 * A deployment with no photo library set up (503 `photo_library_not_configured`, from the list or a connect) shows nothing
 * at all, as the WhatsApp section does when the deployment has no number (Dror, 2026-11-27, regression plan decision 1).
 * Nothing is drawn until the list has answered, so such a deployment never shows the heading for a moment either.
 *
 * The Immich key is read from its field at the moment of sending and the field emptied at once, whatever the answer. It is
 * never kept in React state, a query cache, a mutation's variables, storage or a URL, and no answer carries it back.
 */
export function PhotoLibrary() {
  const inMiniApp = useLocation().pathname.startsWith("/mini-app");
  const me = useQuery({ queryKey: ["me"], queryFn: getMe, retry: false });
  const scoped = me.data?.scope === "telegram";
  const list = useQuery({ queryKey: QUERY_KEY, queryFn: getPhotoConnections, retry: false, enabled: me.isSuccess && !scoped && !inMiniApp });
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // The status line from the return from Google. Kept in state so it outlives the URL it came in: the parameters are removed
  // (a replace, no reload) as soon as they are read, so a refresh or a shared address never replays them.
  const [returned, setReturned] = useState<GoogleReturn | null>(null);
  useEffect(() => {
    if (inMiniApp) return;
    const result = readGoogleReturn(location.search);
    if (!result) return;
    setReturned(result);
    void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    navigate({ pathname: location.pathname, search: withoutGoogleReturn(location.search), hash: location.hash }, { replace: true });
  }, [inMiniApp, location.pathname, location.search, location.hash, navigate, queryClient]);
  const [lostConfig, setLostConfig] = useState(false);
  // An id, looked up in the live list: a connection disconnected while its form was open takes the form with it.
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);
  // The Immich connect form is its own step: a service's button opens it, so a person is asked only what that service needs.
  const [addingImmich, setAddingImmich] = useState(false);
  // Google's step is an explanation, then a full page load to Google (no form: nothing is typed here).
  const [addingGoogle, setAddingGoogle] = useState(false);
  const inPanel = useInPanel();
  if (inMiniApp || !me.isSuccess) return null;
  const unavailable = lostConfig || notConfigured(list.error);
  if (!scoped && (list.isPending || unavailable)) return null;
  const connections = list.data?.connections ?? [];
  const googleOffered = list.data?.providers.google === true;
  const immich = connections.find((connection) => connection.service === "immich");
  const googleConnection = connections.find((connection) => connection.service === "google_photos");
  const many = connections.length > 1;
  const reconnecting = connections.find((connection) => connection.id === reconnectingId && connection.service === "immich") ?? null;
  const showImmichForm = list.isSuccess && ((addingImmich && !immich) || reconnecting !== null);
  const showGoogleStep = list.isSuccess && addingGoogle && googleOffered && !googleConnection && !showImmichForm;
  const showForm = showImmichForm || showGoogleStep;
  return (
    <section className="trip-section photo-library">
      <h2>Photo library</h2>
      <div className="workflow-card photo-library-card">
        {scoped ? (inPanel ? null : <p>Signed in with Telegram: to connect a photo library, sign in with your password.</p>)
          : <>
            <Hint><p>
              Connect your own photo library and Kinerary adds your trips' photos to an album in it, with each photo's story
              written on it: its caption, the moment it belongs to, who took it, and where and when. Kinerary never deletes
              anything in your library, not even a photo later removed from a trip. With Immich it can create a share link for an
              album so the family can open it; Google Photos gives apps no way to make one.
            </p></Hint>
            {/* A load that failed by itself is a status, not an alert: the alert is kept for an answer to something the person did. */}
            {list.isError && <div className="notice" role="status">We could not load your photo libraries. Please retry.</div>}
            {returned && <div className={`notice photo-return photo-return-${returned.kind}`} role="status">{returned.text}</div>}
            {!showForm && list.isSuccess && connections.length === 0 && <p className="subtle">No photo library is connected yet.</p>}
            {!showForm && connections.length > 0 && (
              <ul className="photo-connections">
                {connections.map((connection) => (
                  <ConnectionRow
                    key={connection.id} connection={connection} many={many}
                    onReconnect={() => setReconnectingId(connection.id)} onUnavailable={() => setLostConfig(true)}
                  />
                ))}
              </ul>
            )}
            {showGoogleStep && <GoogleStep onBack={() => setAddingGoogle(false)} />}
            {showImmichForm && (
              <ImmichForm
                key={reconnecting?.id ?? "new"} reconnect={reconnecting}
                onDone={() => { setReconnectingId(null); setAddingImmich(false); }} onUnavailable={() => setLostConfig(true)}
              />
            )}
            {!showForm && list.isSuccess && (
              <div className="photo-services">
                {!immich && (
                  <div className="photo-service-tile photo-service-immich">
                    <PhotoServiceMark service="immich" size={28} />
                    <div><strong>Immich</strong><small>Your own Immich server. You paste its address and a key you make in Immich.</small></div>
                    <button type="button" className="button button-small photo-connect" onClick={() => setAddingImmich(true)}>Connect Immich</button>
                  </div>
                )}
                {!googleConnection && (
                  <div className="photo-service-tile photo-service-google_photos">
                    <PhotoServiceMark service="google_photos" size={28} />
                    {googleOffered
                      ? <div><strong>Google Photos</strong><small>Your own Google Photos. You sign in on Google's own page and choose to let Kinerary add photos.</small></div>
                      : <div><strong>Google Photos</strong><small>Coming soon: you will sign in on Google's own page and choose to let Kinerary add photos.</small></div>}
                    <button type="button" className="button button-small photo-connect" disabled={!googleOffered} onClick={() => setAddingGoogle(true)}>Connect Google Photos</button>
                  </div>
                )}
              </div>
            )}
          </>}
      </div>
    </section>
  );
}

/**
 * Google Photos' own step: what Kinerary will do, said before the browser leaves for Google. Continue is a full page load to the
 * server's start address (never a fetch: Google's page must be the top page); the server sends the browser back to My trips.
 * Nothing is typed here and nothing is kept: no code, state or token ever passes through this page.
 */
function GoogleStep({ onBack }: { onBack: () => void }) {
  return (
    <div className="photo-library-form photo-service-google_photos">
      <h3 className="photo-service-title"><PhotoServiceMark service="google_photos" size={20} />Connect Google Photos</h3>
      <div className="photo-explain">
        <p>You will sign in on Google's own page and choose to let Kinerary use your Google Photos. Kinerary:</p>
        <ul>
          <li>adds each trip's photos to an album it makes in your Google Photos, with one album per trip;</li>
          <li>never reads or changes your own albums, and never deletes anything;</li>
          <li>makes no share link: Google does not let an app make one. The photos are copied into each trip's own album in your Google Photos, and you can share it from there.</li>
        </ul>
      </div>
      <div className="button-row">
        <button type="button" className="button button-small photo-connect" onClick={() => navigateTo(GOOGLE_PHOTOS_START_PATH)}>Continue</button>
        <button type="button" className="text-button" onClick={onBack}>Back</button>
      </div>
    </div>
  );
}

function ImmichForm({ reconnect, onDone, onUnavailable }: { reconnect: PhotoConnection | null; onDone: () => void; onUnavailable: () => void }) {
  const queryClient = useQueryClient();
  const keyField = useRef<HTMLInputElement>(null);
  const [serverUrl, setServerUrl] = useState(reconnect?.serverUrl ?? "");
  const [publicUrl, setPublicUrl] = useState(reconnect?.publicUrl ?? "");
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending || !keyField.current) return;
    // The key goes from the field into the request body and nowhere else; the field is emptied before the answer comes.
    // Trimmed: a key pasted with a trailing space or line break is still the key (Immich keys hold no spaces).
    const apiKey = keyField.current.value.trim();
    keyField.current.value = "";
    setPending(true);
    setProblem("");
    try {
      const address = publicUrl.trim();
      await connectImmich({ serverUrl: serverUrl.trim(), apiKey, ...(address ? { publicUrl: address } : {}) });
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
      onDone();
    } catch (error) {
      if (notConfigured(error)) { onUnavailable(); return; }
      if (error instanceof ApiError && error.code === "NOT_FOUND") void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
      setProblem(sentenceOf(error));
    } finally {
      if (keyField.current) keyField.current.value = "";
      setPending(false);
    }
  };
  const label = reconnect ? "Reconnect Immich" : "Connect Immich";
  return (
    <form className="compact-form photo-library-form photo-service-immich" onSubmit={submit} autoComplete="off">
      <h3 className="photo-service-title"><PhotoServiceMark service="immich" size={20} />{label}</h3>
      <div className="photo-explain">
        <p>Kinerary needs two things from your Immich:</p>
        <ol>
          <li><strong>The address</strong> you open Immich at in your browser, starting with https://. It has to be reachable from the internet, not only from your home network.</li>
          <li><strong>An API key.</strong> In Immich open Account Settings, then API Keys, choose New API Key, name it Kinerary, allow these permissions, and copy the key.
            <ul className="photo-permissions" aria-label="Permissions the key needs">
              {IMMICH_PERMISSIONS.map((permission) => <li key={permission}><code>{permission}</code></li>)}
            </ul>
          </li>
        </ol>
        <p>Kinerary keeps the key encrypted, never shows it again, and only adds photos and albums: it never deletes anything.</p>
      </div>
      <label>Server address
        <input type="text" inputMode="url" dir="ltr" required spellCheck={false} autoComplete="off" placeholder="https://photos.example.com"
          value={serverUrl} onChange={(event) => setServerUrl(event.target.value)} />
      </label>
      <label>API key
        <input ref={keyField} type="password" dir="ltr" required spellCheck={false} autoComplete="off" defaultValue="" />
      </label>
      <label>Public address (optional)
        <input type="text" inputMode="url" dir="ltr" spellCheck={false} autoComplete="off" placeholder="https://share.example.com"
          value={publicUrl} onChange={(event) => setPublicUrl(event.target.value)} />
      </label>
      <small className="subtle">Only if the family opens your Immich at a different address. Share links use it.</small>
      {problem && <p className="notice" role="alert">{problem}</p>}
      <div className="button-row">
        <button className="button button-small photo-connect" disabled={pending}>{pending ? "Checking with Immich…" : label}</button>
        <button type="button" className="text-button" onClick={onDone} disabled={pending}>{reconnect ? "Cancel" : "Back"}</button>
      </div>
    </form>
  );
}

function ConnectionRow({ connection, many, onReconnect, onUnavailable }: {
  connection: PhotoConnection; many: boolean; onReconnect: () => void; onUnavailable: () => void;
}) {
  const queryClient = useQueryClient();
  const google = connection.service === "google_photos";
  const [verdict, setVerdict] = useState("");
  const [confirming, setConfirming] = useState(false);
  const failed = (error: unknown) => {
    if (notConfigured(error)) onUnavailable();
    else if (error instanceof ApiError && error.code === "NOT_FOUND") void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
  };
  const replace = (next: PhotoConnection) =>
    queryClient.setQueryData<PhotoConnectionList>(QUERY_KEY, (old) => old && { ...old, connections: old.connections.map((entry) => entry.id === next.id ? next : entry) });
  const test = useMutation({
    mutationFn: () => testPhotoConnection(connection.id),
    onMutate: () => setVerdict(""),
    onSuccess: ({ connection: next, check }) => {
      replace(next);
      setVerdict(check.ok
        ? (google ? "Google Photos answered and still accepts the connection." : "Immich answered and accepted the key.")
        : sentenceFor(check.error, { permission: check.permission }));
    },
    onError: failed,
  });
  const makeDefault = useMutation({
    mutationFn: () => setDefaultPhotoConnection(connection.id),
    onSettled: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
    onError: failed,
  });
  const disconnect = useMutation({
    mutationFn: () => disconnectPhotoConnection(connection.id),
    // The answer carries the remaining connections only: the providers the list already had stay.
    onSuccess: (remaining) => {
      setConfirming(false);
      queryClient.setQueryData<PhotoConnectionList>(QUERY_KEY, (old) => old && { ...old, connections: remaining });
    },
    onError: failed,
  });
  const error = test.error ?? makeDefault.error ?? disconnect.error;
  const needsReconnect = connection.state === "needs_reconnect";
  const busy = test.isPending || makeDefault.isPending || disconnect.isPending;
  return (
    <li className={`photo-connection photo-service-${connection.service}`}>
      <div className="photo-connection-head">
        <PhotoServiceMark service={connection.service} />
        <strong>{serviceName(connection)}</strong>
        {many && connection.isDefault && <span className="status-chip">Default</span>}
      </div>
      {connection.serverUrl && <bdi dir="ltr" className="photo-address">{connection.serverUrl}</bdi>}
      {needsReconnect
        ? <p className="photo-state photo-state-reconnect">{google
          ? "Needs reconnecting: Google no longer accepts the access it gave Kinerary. Photos are kept on the trip site until you reconnect."
          : "Needs reconnecting: the library no longer accepts the key Kinerary has. Photos are kept on the trip site until you reconnect."}</p>
        : <p className="photo-state"><span>Connected</span></p>}
      {connection.lastCheckedAt && <small className="subtle">Last checked {formatDay(connection.lastCheckedAt)}</small>}
      {!needsReconnect && connection.lastErrorCode && <small className="subtle">The last check failed: {sentenceFor(connection.lastErrorCode)}</small>}
      {verdict && <p className="subtle" role="status">{verdict}</p>}
      {Boolean(error) && !notConfigured(error) && <p className="notice" role="alert">{sentenceOf(error)}</p>}
      {confirming
        ? <div className="telegram-confirm" role="group" aria-label="Confirm disconnect">
          <small>{google
            ? "Disconnect Google Photos? Kinerary forgets the access Google gave it, and your trips stop copying photos to it. Nothing in your library is touched."
            : `Disconnect ${serviceName(connection)}? Kinerary deletes the key it keeps for it, and your trips stop copying photos to it. Nothing in your library is touched.`}</small>
          <span>
            <button type="button" className="text-button" onClick={() => disconnect.mutate()} disabled={disconnect.isPending}>Confirm disconnect</button>
            <button type="button" className="text-button" onClick={() => setConfirming(false)}>Keep</button>
          </span>
        </div>
        : <div className="button-row photo-actions">
          {needsReconnect && <button type="button" className="button button-small photo-connect" onClick={google ? () => navigateTo(GOOGLE_PHOTOS_START_PATH) : onReconnect}>Reconnect</button>}
          <button type="button" className="text-button" onClick={() => test.mutate()} disabled={busy}>Test connection</button>
          {many && !connection.isDefault && <button type="button" className="text-button" onClick={() => makeDefault.mutate()} disabled={busy}>Make default</button>}
          <button type="button" className="text-button" onClick={() => { disconnect.reset(); setConfirming(true); }} disabled={busy}>Disconnect</button>
        </div>}
    </li>
  );
}
