import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, NavLink, Route, Routes, useNavigate, useParams } from "react-router-dom";
import kineraryLogo from "../assets/brand/logo.svg";
import NotFoundPage from "../pages/NotFoundPage";
import {
  describeOwnerError, OwnerApiError, ownerApi,
  type OwnerAccountSummary, type OwnerKey, type OwnerTripSummary,
} from "./owner-api";
import { QrCode } from "./QrCode";

/**
 * The owner dashboard's route tree (slice S1), mounted at `/owner/*`. It exists only on the owner host: the first thing it does is ask
 * `GET /v1/owner/session`, and on any other host the API answers 404, which renders the ordinary not-found page, so this tree is not
 * even visible there. It is not linked from the organizer's pages.
 *
 * The password typed at sign-in is held in memory for the enrolment step (React state, never history state, storage or a URL) and
 * dropped when that step ends.
 */

interface PendingEnrolment { username: string; password: string }
const Pending = createContext<{ pending: PendingEnrolment | null; setPending: (value: PendingEnrolment | null) => void }>({ pending: null, setPending: () => {} });

const stamp = (value: string | null) => (value ? new Date(value).toLocaleString() : "never");

export default function OwnerApp() {
  const [pending, setPending] = useState<PendingEnrolment | null>(null);
  const session = useQuery({ queryKey: ["owner-session"], queryFn: ownerApi.session, retry: false, staleTime: 60_000 });
  useEffect(() => { document.title = "Owner — Kinerary"; }, []);

  if (session.isPending) return <main className="placeholder-card"><p role="status">Checking…</p></main>;
  // Not the owner host (or no owner surface at all): this page does not exist here.
  if (session.error instanceof OwnerApiError && session.error.status === 404) return <NotFoundPage />;
  const owner = session.data?.owner ?? null;

  return (
    <Pending.Provider value={{ pending, setPending }}>
      <Routes>
        <Route path="login" element={owner ? <Navigate to="/owner/accounts" replace /> : <LoginPage />} />
        <Route path="enrol" element={owner ? <Navigate to="/owner/accounts" replace /> : <EnrolPage />} />
        <Route path="accounts" element={<Protected owner={owner}><AccountsPage /></Protected>} />
        <Route path="accounts/:id" element={<Protected owner={owner}><AccountPage /></Protected>} />
        <Route path="trips" element={<Protected owner={owner}><TripsPage /></Protected>} />
        <Route path="keys" element={<Protected owner={owner}><KeysPage /></Protected>} />
        <Route path="*" element={<Navigate to={owner ? "/owner/accounts" : "/owner/login"} replace />} />
      </Routes>
    </Pending.Provider>
  );
}

function Protected({ owner, children }: { owner: { id: string; username: string } | null; children: ReactNode }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  if (!owner) return <Navigate to="/owner/login" replace />;
  async function signOut() {
    try { await ownerApi.logout(); } catch { /* an expired session is already out */ }
    // Drop everything the owner had loaded, then ask who is signed in: the answer is 401 and the guard sends the page to sign-in.
    queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== "owner-session" });
    await queryClient.invalidateQueries({ queryKey: ["owner-session"] });
    navigate("/owner/login", { replace: true });
  }
  return (
    <div className="product-shell">
      <header className="product-header">
        <span className="brand"><img className="brand-lockup" src={kineraryLogo} alt="Kinerary" /></span>
        <nav className="dashboard-nav" aria-label="Owner">
          <NavLink to="/owner/accounts">Accounts</NavLink>
          <NavLink to="/owner/trips">Trips</NavLink>
          <NavLink to="/owner/keys">API keys</NavLink>
          <span>{owner.username}</span>
          <button className="text-button" onClick={() => void signOut()}>Sign out</button>
        </nav>
      </header>
      <main className="dashboard-main">{children}</main>
    </div>
  );
}

function Shell({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="product-shell">
      <header className="product-header"><span className="brand"><img className="brand-lockup" src={kineraryLogo} alt="Kinerary" /></span></header>
      <main className="placeholder-card">
        <p className="eyebrow">Owner</p>
        <h1>{title}</h1>
        {children}
      </main>
    </div>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <div className="notice" role="alert">{children}</div>;
}

// ── Sign in ───────────────────────────────────────────────────────────────────

function LoginPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { setPending } = useContext(Pending);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await ownerApi.login({ username, password, ...(recovery ? { recoveryCode: code } : { code }) });
      setPassword(""); setCode("");
      await queryClient.invalidateQueries({ queryKey: ["owner-session"] });
      navigate("/owner/accounts", { replace: true });
    } catch (failure) {
      if (failure instanceof OwnerApiError && failure.code === "ENROLMENT_REQUIRED") {
        setPending({ username, password });
        setPassword("");
        navigate("/owner/enrol");
      } else {
        setError(describeOwnerError(failure));
        setCode("");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell title="Sign in">
      <form className="compact-form" onSubmit={(event) => void submit(event)}>
        <label>User name<input required autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} /></label>
        <label>Password<input required type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        <label>
          {recovery ? "Recovery code" : "Code from your authenticator app"}
          <input
            required value={code} onChange={(event) => setCode(event.target.value)} autoComplete="one-time-code"
            inputMode={recovery ? "text" : "numeric"} {...(recovery ? {} : { pattern: "[0-9]{6}", maxLength: 6 })}
          />
        </label>
        {error && <Notice>{error}</Notice>}
        <button className="button wide" disabled={busy}>Sign in</button>
        <button type="button" className="text-button" onClick={() => { setRecovery(!recovery); setCode(""); }}>
          {recovery ? "Use the authenticator app instead" : "Use a recovery code instead"}
        </button>
      </form>
    </Shell>
  );
}

// ── First sign-in: authenticator enrolment ─────────────────────────────────────

function EnrolPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { pending, setPending } = useContext(Pending);
  const [username, setUsername] = useState(pending?.username ?? "");
  const [password, setPassword] = useState(pending?.password ?? "");
  const [enrolmentToken, setEnrolmentToken] = useState("");
  const [seed, setSeed] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function start(event?: FormEvent) {
    event?.preventDefault();
    setBusy(true); setError(null);
    try { setSeed(await ownerApi.enrolStart({ username, password, enrolmentToken })); } catch (failure) { setError(describeOwnerError(failure)); } finally { setBusy(false); }
  }
  async function confirm(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError(null);
    try {
      const result = await ownerApi.enrolConfirm({ username, password, enrolmentToken, code });
      setRecoveryCodes(result.recoveryCodes);
      setPassword(""); setEnrolmentToken(""); setSeed(null); setPending(null);
    } catch (failure) {
      setError(describeOwnerError(failure)); setCode("");
    } finally { setBusy(false); }
  }

  async function done() {
    setRecoveryCodes(null);
    await queryClient.invalidateQueries({ queryKey: ["owner-session"] });
    navigate("/owner/accounts", { replace: true });
  }

  if (recoveryCodes) {
    return (
      <Shell title="Save your recovery codes">
        <p>Each code signs you in once if you lose your authenticator app. They are shown now and never again. Keep them somewhere safe and offline.</p>
        <ul aria-label="Recovery codes" style={{ columns: 2, fontFamily: "ui-monospace, monospace", fontSize: 18, lineHeight: 1.9 }}>
          {recoveryCodes.map((item) => <li key={item}>{item}</li>)}
        </ul>
        <button className="button wide" onClick={() => void done()}>I have saved them</button>
      </Shell>
    );
  }

  return (
    <Shell title="Set up your authenticator">
      {!seed ? (
        <form className="compact-form" onSubmit={(event) => void start(event)}>
          <p>Sign-in needs a six-digit code from an authenticator app. Enter your password and the one-time enrolment code you were given (it is valid for 24 hours) to see the code to add.</p>
          <label>User name<input required autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} /></label>
          <label>Password<input required type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
          <label>Enrolment code<input required autoComplete="off" spellCheck={false} value={enrolmentToken} onChange={(event) => setEnrolmentToken(event.target.value)} /></label>
          {error && <Notice>{error}</Notice>}
          <button className="button wide" disabled={busy}>Continue</button>
          <Link className="text-button" to="/owner/login">Back to sign in</Link>
        </form>
      ) : (
        <form className="compact-form" onSubmit={(event) => void confirm(event)}>
          <p>Scan this with your authenticator app, or open the link on this phone. It is shown only now.</p>
          <QrCode value={seed.otpauthUri} label="Authenticator setup code" />
          <p>
            <a href={seed.otpauthUri}>Open in an authenticator app</a><br />
            Or type this key in: <code aria-label="Setup key">{seed.secret}</code>
          </p>
          <label>
            The six-digit code it shows now
            <input required value={code} onChange={(event) => setCode(event.target.value)} inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} />
          </label>
          {error && <Notice>{error}</Notice>}
          <button className="button wide" disabled={busy}>Turn on and sign in</button>
        </form>
      )}
    </Shell>
  );
}

// ── Accounts, trips ───────────────────────────────────────────────────────────

function Loading({ query, label }: { query: { isPending: boolean; isError: boolean }; label: string }) {
  if (query.isPending) return <p role="status">Loading {label}…</p>;
  if (query.isError) return <Notice>Could not load {label}.</Notice>;
  return null;
}

function AccountsPage() {
  const accounts = useQuery({ queryKey: ["owner-accounts"], queryFn: ownerApi.accounts });
  const rows: OwnerAccountSummary[] = accounts.data?.accounts ?? [];
  return (
    <>
      <div className="page-title"><div><p className="eyebrow">Every account</p><h1>Accounts</h1></div></div>
      <Loading query={accounts} label="accounts" />
      {accounts.data && (rows.length === 0 ? <p>No accounts yet.</p> : (
        <table>
          <thead><tr><th>Account</th><th>Created</th><th>Trips</th><th>Active trips</th><th>Last activity</th></tr></thead>
          <tbody>
            {rows.map((account) => (
              <tr key={account.id}>
                <td><Link to={`/owner/accounts/${account.id}`}>{account.displayName}</Link></td>
                <td>{stamp(account.createdAt)}</td><td>{account.tripCount}</td><td>{account.activeTripCount}</td><td>{stamp(account.lastActivityAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </>
  );
}

function AccountPage() {
  const { id = "" } = useParams();
  const account = useQuery({ queryKey: ["owner-account", id], queryFn: () => ownerApi.account(id), retry: false });
  if (account.error instanceof OwnerApiError && account.error.status === 404) return <><p>No such account.</p><Link to="/owner/accounts">Back to accounts</Link></>;
  return (
    <>
      <div className="page-title">
        <div><p className="eyebrow">Account</p><h1>{account.data?.displayName ?? "Account"}</h1></div>
        <Link className="text-button" to="/owner/accounts">All accounts</Link>
      </div>
      <Loading query={account} label="the account" />
      {account.data && (
        <>
          <p>{account.data.tripCount} trips, {account.data.activeTripCount} active. Created {stamp(account.data.createdAt)}. Last activity {stamp(account.data.lastActivityAt)}.</p>
          {account.data.trips.length === 0 ? <p>No trips.</p> : (
            <table>
              <thead><tr><th>Trip</th><th>State</th><th>Role</th><th>Last activity</th></tr></thead>
              <tbody>
                {account.data.trips.map((trip) => (
                  <tr key={trip.id}><td>{trip.slug}</td><td>{trip.state}{trip.active ? " (active)" : ""}</td><td>{trip.role}</td><td>{stamp(trip.lastActivityAt)}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </>
  );
}

function TripsPage() {
  const trips = useQuery({ queryKey: ["owner-trips"], queryFn: ownerApi.trips });
  const rows: OwnerTripSummary[] = trips.data?.trips ?? [];
  return (
    <>
      <div className="page-title"><div><p className="eyebrow">Every trip</p><h1>Trips</h1></div></div>
      <Loading query={trips} label="trips" />
      {trips.data && (rows.length === 0 ? <p>No trips yet.</p> : (
        <table>
          <thead><tr><th>Trip</th><th>State</th><th>Owner</th><th>Members</th><th>Channels</th><th>Last activity</th></tr></thead>
          <tbody>
            {rows.map((trip) => (
              <tr key={trip.id}>
                <td>{trip.slug}</td><td>{trip.state}{trip.active ? " (active)" : ""}</td>
                <td>{trip.owner ? <Link to={`/owner/accounts/${trip.owner.id}`}>{trip.owner.displayName}</Link> : "—"}</td>
                <td>{trip.memberCount}</td><td>{trip.channels.length ? trip.channels.join(", ") : "none"}</td><td>{stamp(trip.lastActivityAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </>
  );
}

// ── API keys ───────────────────────────────────────────────────────────────────

function KeysPage() {
  const queryClient = useQueryClient();
  const keys = useQuery({ queryKey: ["owner-keys"], queryFn: ownerApi.keys });
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"read" | "act">("read");
  const [shown, setShown] = useState<{ name: string; secret: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: () => ownerApi.createKey({ name: name.trim(), scope }),
    onSuccess: (result) => { setShown({ name: result.key.name, secret: result.secret }); setName(""); setError(null); void queryClient.invalidateQueries({ queryKey: ["owner-keys"] }); },
    onError: (failure) => setError(describeOwnerError(failure)),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => ownerApi.revokeKey(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["owner-keys"] }),
    onError: (failure) => setError(describeOwnerError(failure)),
  });
  const rows: OwnerKey[] = keys.data?.keys ?? [];

  return (
    <>
      <div className="page-title"><div><p className="eyebrow">For scripts and tools</p><h1>API keys</h1></div></div>
      <p className="subtle">
        A key opens <code>/v1/owner/*</code> from a script. <strong>Read</strong> keys read; <strong>act</strong> keys may also do what the page offers.
        The key is shown once, when it is made, and only a digest is kept.
      </p>
      <form className="compact-form" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
        <label>Name<input required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label>Scope
          <select value={scope} onChange={(event) => setScope(event.target.value as "read" | "act")}>
            <option value="read">Read</option><option value="act">Act</option>
          </select>
        </label>
        <button className="button wide" disabled={create.isPending}>Create key</button>
      </form>
      {error && <Notice>{error}</Notice>}
      {shown && (
        <div className="notice" role="status">
          <p>Key “{shown.name}” — copy it now. It will not be shown again.</p>
          <code aria-label="New key" style={{ wordBreak: "break-all" }}>{shown.secret}</code>
          <p><button className="text-button" onClick={() => setShown(null)}>I have copied it</button></p>
        </div>
      )}
      <Loading query={keys} label="keys" />
      {keys.data && (rows.length === 0 ? <p>No keys yet.</p> : (
        <table>
          <thead><tr><th>Name</th><th>Scope</th><th>Starts with</th><th>Created</th><th>Last used</th><th /></tr></thead>
          <tbody>
            {rows.map((key) => (
              <tr key={key.id}>
                <td>{key.name}</td><td>{key.scope}</td><td><code>{key.prefix}…</code></td><td>{stamp(key.createdAt)}</td><td>{stamp(key.lastUsedAt)}</td>
                <td>{key.revokedAt ? "revoked" : <button className="text-button" onClick={() => revoke.mutate(key.id)}>Revoke</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </>
  );
}
