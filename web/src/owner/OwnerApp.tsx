import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { CoverageSection } from "./CoverageSection";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import kineraryLogo from "../assets/brand/logo.svg";
import NotFoundPage from "../pages/NotFoundPage";
import {
  describeOwnerError, OwnerApiError, ownerApi,
  type OwnerAccountSummary, type OwnerKey, type OwnerTripSummary, type OwnerCostSource, type OwnerUsageGroup, type OwnerUsageMeasures,
} from "./owner-api";
import { QrCode } from "./QrCode";
import { money } from "./money";
import { plural, tripStateWords, whenOrNever } from "./words";
import { dayLabel } from "./cost-chart-model";
import { CostChart } from "./CostChart";
import { AccountReset } from "./AccountReset";
import { readPasswordReset } from "./account-reset-api";
import AnnouncementsPage from "./AnnouncementsPage";
import LivePage from "./LivePage";
import FlightServicePage from "./FlightServicePage";
import ModelsPage from "./ModelsPage";
import ProfilesPage from "./ProfilesPage";
import HelpfulnessPage from "./HelpfulnessPage";
import HelpfulnessTripPage from "./HelpfulnessTripPage";
import { AccountStrategy, TripStrategy } from "./StrategySections";
import { ScopedModels, useScopedModels } from "./ScopedModels";
import AlertsSection from "./AlertsSection";
import OperationsPage from "./OperationsPage";
import TripOperations from "./TripOperations";

/**
 * The owner dashboard's route tree (slice S1), mounted at `/owner/*`. It exists only on the owner host: the first thing it does is ask
 * `GET /v1/owner/session`, and on any other host the API answers 404, which renders the ordinary not-found page, so this tree is not
 * even visible there. It is not linked from the organizer's pages.
 *
 * Sign-in never learns whether an account has an authenticator yet (the API answers a right password on such an account exactly as a
 * wrong one), so the page cannot be sent to enrolment by an answer. The sign-in page always offers "first time here" instead, and the
 * enrolment page asks for the password again together with the one-time code; nothing typed at sign-in is carried over.
 */

const stamp = (value: string | null) => whenOrNever(value);

export default function OwnerApp() {
  const session = useQuery({ queryKey: ["owner-session"], queryFn: ownerApi.session, retry: false, staleTime: 60_000 });
  useEffect(() => { document.title = "Owner — Kinerary"; }, []);

  if (session.isPending) return <main className="placeholder-card"><p role="status">Checking…</p></main>;
  // Not the owner host (or no owner surface at all): this page does not exist here.
  if (session.error instanceof OwnerApiError && session.error.status === 404) return <NotFoundPage />;
  const owner = session.data?.owner ?? null;

  return (
    <>
      <Routes>
        <Route path="login" element={owner ? <Navigate to="/owner/accounts" replace /> : <LoginPage />} />
        <Route path="enrol" element={owner ? <Navigate to="/owner/accounts" replace /> : <EnrolPage />} />
        <Route path="accounts" element={<Protected owner={owner}><AccountsPage /></Protected>} />
        <Route path="accounts/:id" element={<Protected owner={owner}><AccountPage /></Protected>} />
        <Route path="live" element={<Protected owner={owner}><LivePage /></Protected>} />
        <Route path="trips" element={<Protected owner={owner}><TripsPage /></Protected>} />
        <Route path="trips/:id" element={<Protected owner={owner}><TripPage /></Protected>} />
        <Route path="operations" element={<Protected owner={owner}><OperationsPage /></Protected>} />
        <Route path="helpfulness" element={<Protected owner={owner}><HelpfulnessPage /></Protected>} />
        <Route path="helpfulness/trips/:id" element={<Protected owner={owner}><HelpfulnessTripPage /></Protected>} />
        <Route path="flights" element={<Protected owner={owner}><FlightServicePage /></Protected>} />
        <Route path="cost" element={<Protected owner={owner}><CostPage /></Protected>} />
        <Route path="announcements" element={<Protected owner={owner}><AnnouncementsPage /></Protected>} />
        <Route path="models" element={<Protected owner={owner}><ModelsPage /></Protected>} />
        <Route path="profiles" element={<Protected owner={owner}><ProfilesPage /></Protected>} />
        <Route path="keys" element={<Protected owner={owner}><KeysPage /></Protected>} />
        <Route path="*" element={<Navigate to={owner ? "/owner/accounts" : "/owner/login"} replace />} />
      </Routes>
    </>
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
    <div className="product-shell owner-shell">
      <OwnerHeader username={owner.username} onSignOut={() => void signOut()} />
      <main className="dashboard-main">{children}</main>
    </div>
  );
}

const NAV_GROUPS: Array<{ label: string; links: Array<{ to: string; label: string }> }> = [
  { label: "Monitor", links: [{ to: "live", label: "Live" }, { to: "trips", label: "Trips" }, { to: "accounts", label: "Accounts" }, { to: "operations", label: "Operations" }, { to: "helpfulness", label: "Helpfulness" }] },
  { label: "Money", links: [{ to: "cost", label: "Cost" }, { to: "flights", label: "Flights" }] },
  { label: "Settings", links: [{ to: "models", label: "Models" }, { to: "profiles", label: "Profiles" }, { to: "announcements", label: "Announcements" }, { to: "keys", label: "API keys" }] },
];

/** The name of the page the owner is on, from the first part of the address, so a trip's own page reads "Trips". */
export function currentPageName(pathname: string): string | null {
  const first = pathname.split("/").filter(Boolean)[1];
  for (const group of NAV_GROUPS) for (const link of group.links) if (link.to === first) return link.label;
  return null;
}

/**
 * The owner's header. Wide, it is the three link groups and the user line, as it always was. Under 640 px (the stylesheet decides) the
 * links are folded behind one "Menu" button that names the current page; the nav stays in the page and is only hidden, so the wide layout
 * is untouched. The menu opens on the button and closes when a link is chosen, when the address changes, and on Escape.
 */
function OwnerHeader({ username, onSignOut }: { username: string; onSignOut: () => void }) {
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const here = currentPageName(pathname);
  useEffect(() => { setOpen(false); }, [pathname]);
  return (
    <header
      className="product-header"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) { setOpen(false); document.getElementById("owner-menu-button")?.focus(); }
      }}
    >
      <span className="brand"><img className="brand-lockup" src={kineraryLogo} alt="Kinerary" /></span>
      <button
        id="owner-menu-button" type="button" className="owner-menu-button" aria-expanded={open} aria-controls="owner-nav"
        onClick={() => setOpen((value) => !value)}
      >
        Menu{here ? <span className="owner-menu-here"> · {here}</span> : null}
      </button>
      <nav
        id="owner-nav" className={`dashboard-nav owner-nav${open ? " owner-nav-open" : ""}`} aria-label="Owner"
        onClick={(event) => { if ((event.target as HTMLElement).closest("a")) setOpen(false); }}
      >
        {NAV_GROUPS.map((group) => (
          <div key={group.label} className="owner-nav-group" role="group" aria-label={group.label}>
            <span className="owner-nav-label" aria-hidden="true">{group.label}</span>
            {group.links.map((link) => <NavLink key={link.to} to={`/owner/${link.to}`}>{link.label}</NavLink>)}
          </div>
        ))}
        <div className="owner-nav-user">
          <span>{username}</span>
          <button className="text-button" onClick={onSignOut}>Sign out</button>
        </div>
      </nav>
    </header>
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
      setError(describeOwnerError(failure));
      setCode("");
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
        <Link className="text-button" to="/owner/enrol">First time here? Set up your authenticator</Link>
      </form>
    </Shell>
  );
}

// ── First sign-in: authenticator enrolment ─────────────────────────────────────

function EnrolPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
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
      setPassword(""); setEnrolmentToken(""); setSeed(null);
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

/** "Ready, private (active)"; a trip whose state is already "active" says it once. */
const stateWithUse = (state: string, active: boolean) => `${tripStateWords(state)}${active && state !== "active" ? " (active)" : ""}`;

function AccountsPage() {
  const accounts = useQuery({ queryKey: ["owner-accounts"], queryFn: ownerApi.accounts });
  const rows: OwnerAccountSummary[] = accounts.data?.accounts ?? [];
  return (
    <>
      <div className="page-title"><div><p className="eyebrow">Every account</p><h1>Accounts</h1></div></div>
      <Loading query={accounts} label="accounts" />
      {accounts.data && (rows.length === 0 ? <p>No accounts yet.</p> : (
        <table className="owner-stack-table" aria-label="Accounts">
          <thead><tr><th>Account</th><th>Created</th><th className="num">Trips</th><th className="num">Active trips</th><th>Last activity</th></tr></thead>
          <tbody>
            {rows.map((account) => (
              <tr key={account.id}>
                <td className="stack-title"><Link to={`/owner/accounts/${account.id}`}>{account.displayName}</Link></td>
                <td data-label="Created">{stamp(account.createdAt)}</td><td className="num" data-label="Trips">{account.tripCount}</td><td className="num" data-label="Active trips">{account.activeTripCount}</td><td data-label="Last activity">{stamp(account.lastActivityAt)}</td>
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
          <p>{plural(account.data.tripCount, "trip")}, {account.data.activeTripCount} active. Created {stamp(account.data.createdAt)}. Last activity {stamp(account.data.lastActivityAt)}.</p>
          <AccountReset accountId={id} facts={readPasswordReset(account.data)} />
          {account.data.trips.length === 0 ? <p>No trips.</p> : (
            <table className="owner-stack-table" aria-label="Trips of this account">
              <thead><tr><th>Trip</th><th>State</th><th>Role</th><th>Last activity</th></tr></thead>
              <tbody>
                {account.data.trips.map((trip) => (
                  <tr key={trip.id}><td className="stack-title slug-cell"><Link to={`/owner/trips/${trip.id}`} title={trip.slug}>{trip.slug}</Link></td><td data-label="State">{stateWithUse(trip.state, trip.active)}</td><td data-label="Role">{trip.role}</td><td data-label="Last activity">{stamp(trip.lastActivityAt)}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          <AccountStrategy id={id} />
          <ScopedModels scope="account" id={id} />
          <UsageSection
            title="Usage attributed to this person"
            blurb="Most calls record no person, so these numbers are lower than the totals on the Cost page: they count only the calls that name this person."
            filter={{ user: id }} breakdowns={[{ by: "service", heading: "Functionality" }, { by: "trip", heading: "Trip" }]}
          />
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
        <div className="table-scroll">
        <table className="owner-stack-table trips-table" aria-label="Trips">
          <thead><tr><th>Trip</th><th>State</th><th>Owner</th><th className="num">Members</th><th>Channels</th><th>Last activity</th></tr></thead>
          <tbody>
            {rows.map((trip) => (
              <tr key={trip.id}>
                <td className="stack-title slug-cell"><Link to={`/owner/trips/${trip.id}`} title={trip.slug}>{trip.slug}</Link></td><td data-label="State">{stateWithUse(trip.state, trip.active)}</td>
                <td data-label="Owner">{trip.owner ? <Link to={`/owner/accounts/${trip.owner.id}`}>{trip.owner.displayName}</Link> : "—"}</td>
                <td className="num" data-label="Members">{trip.memberCount}</td><td data-label="Channels">{trip.channels.length ? trip.channels.join(", ") : "none"}</td><td data-label="Last activity">{stamp(trip.lastActivityAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      ))}
    </>
  );
}

function TripPage() {
  const { id = "" } = useParams();
  const view = useScopedModels("trip", id);
  if (view.error instanceof OwnerApiError && view.error.status === 404) return <><p>No such trip.</p><Link to="/owner/trips">Back to trips</Link></>;
  return (
    <>
      <div className="page-title">
        <div><p className="eyebrow">Trip</p><h1>{view.data?.label ?? "Trip"}</h1></div>
        <Link className="text-button" to="/owner/trips">All trips</Link>
      </div>
      {view.isPending || view.isError ? <Loading query={view} label="the trip" /> : (
        <p>State: {view.data.retired ? "Retired" : tripStateWords(view.data.state)}.</p>
      )}
      <p><Link to={`/owner/helpfulness/trips/${encodeURIComponent(id)}`}>Helpfulness scorecard for this trip</Link></p>
      <TripOperations tripId={id} label={view.data?.label ?? id} />
      <TripStrategy id={id} />
      <ScopedModels scope="trip" id={id} />
      <UsageSection
        title="Usage for this trip"
        blurb="Only the calls that name this trip are counted, so these numbers can be lower than the trip's real use."
        filter={{ trip: id }} breakdowns={[{ by: "service", heading: "Functionality" }]}
      />
    </>
  );
}

// ── Cost ───────────────────────────────────────────────────────────────────────

const GROUP_TABS: Array<{ by: OwnerUsageGroup; label: string }> = [
  { by: "trip", label: "By trip" }, { by: "service", label: "By service" }, { by: "user", label: "By user" },
  { by: "model", label: "By model" }, { by: "day", label: "Over time" },
];
const day = (date: Date) => date.toISOString().slice(0, 10);
const count = (value: number) => value.toLocaleString("en-US");

const SOURCE_WORDS: Record<OwnerCostSource, { short: string; long: string }> = {
  reported: { short: "reported", long: "the providers reported this cost on the calls" },
  estimated: { short: "estimated", long: "an estimate, not money a provider billed: a companion's own, or what the Claude CLI says the call would cost at API prices" },
  computed: { short: "from prices", long: "worked out from the price table below, because the provider reported no cost" },
  mixed: { short: "mixed", long: "some calls reported a cost, and others are estimated or priced from the table below" },
};

/** The cost, then where it comes from, then how many calls it leaves out. Unknown is the word, never $0. */
function costCell(measures: Pick<OwnerUsageMeasures, "costUsd" | "unpricedCalls" | "costSource">) {
  if (measures.costUsd === null) return <>unknown</>;
  const source = measures.costSource ? SOURCE_WORDS[measures.costSource] : null;
  return (
    <>
      {money(measures.costUsd)}
      {source ? <span className="subtle" title={source.long}> {source.short}</span> : null}
      {measures.unpricedCalls > 0 ? <span className="subtle"> + {measures.unpricedCalls} unknown</span> : null}
    </>
  );
}

/** One sentence for the totals: how many calls each kind of cost covers, so a total is never read as more certain than it is. */
function costBreakdown(totals: OwnerUsageMeasures): string | null {
  const parts = [
    totals.reportedCalls ? `${totals.reportedCalls} reported by the provider` : null,
    totals.estimatedCalls ? `${totals.estimatedCalls} estimated` : null,
    totals.computedCalls ? `${totals.computedCalls} worked out from the price table` : null,
    totals.unpricedCalls ? `${totals.unpricedCalls} unknown` : null,
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : `Of ${plural(totals.calls, "call")}: ${parts.join(", ")}.`;
}

/** The last 30 days of the usage report for one account or one trip, split as asked. The Cost page's own figures and cells, no new API. */
function UsageSection({ title, blurb, filter, breakdowns }: {
  title: string; blurb: string; filter: { trip?: string; user?: string }; breakdowns: Array<{ by: OwnerUsageGroup; heading: string }>;
}) {
  const [period] = useState(() => ({ from: day(new Date(Date.now() - 29 * 86_400_000)), to: day(new Date()) }));
  const titleId = `usage-${filter.user ? "account" : "trip"}`;
  return (
    <section aria-labelledby={titleId}>
      <h2 id={titleId}>{title}</h2>
      <p className="subtle">{blurb} The last 30 days, {period.from} to {period.to}.</p>
      {breakdowns.map((breakdown, index) => <UsageBreakdown key={breakdown.by} breakdown={breakdown} period={period} filter={filter} withTotals={index === 0} />)}
    </section>
  );
}

function UsageBreakdown({ breakdown, period, filter, withTotals }: {
  breakdown: { by: OwnerUsageGroup; heading: string }; period: { from: string; to: string }; filter: { trip?: string; user?: string }; withTotals: boolean;
}) {
  const query = useQuery({
    queryKey: ["owner-usage", breakdown.by, period.from, period.to, filter.trip ?? null, filter.user ?? null],
    queryFn: () => ownerApi.usage({ by: breakdown.by, ...period, ...filter }),
    retry: false,
  });
  const data = query.data;
  return (
    <>
      {query.error ? <Notice>{describeOwnerError(query.error)}</Notice> : <Loading query={query} label="usage" />}
      {data && withTotals && data.rows.length > 0 ? (
        <dl aria-label="Totals" style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
          <div><dt>Calls</dt><dd>{count(data.totals.calls)}</dd></div>
          <div><dt>Tokens in</dt><dd>{count(data.totals.inputTokens)}</dd></div>
          <div><dt>Tokens out</dt><dd>{count(data.totals.outputTokens)}</dd></div>
          <div><dt>Cost</dt><dd>{costCell(data.totals)}</dd></div>
        </dl>
      ) : null}
      {data ? (data.rows.length === 0 ? <p>No calls in this period.</p> : (
        <div className="table-scroll">
          <table aria-label={`Usage by ${breakdown.heading.toLowerCase()}`}>
            <thead><tr><th>{breakdown.heading}</th><th className="num">Calls</th><th className="num">Tokens in</th><th className="num">Tokens out</th><th className="num">Cost</th></tr></thead>
            <tbody>
              {data.rows.map((row) => (
                <tr key={row.key ?? "unattributed"}>
                  <td>{row.label ?? row.key ?? `unattributed ${breakdown.by}`}</td>
                  <td className="num">{count(row.calls)}</td><td className="num">{count(row.inputTokens)}</td><td className="num">{count(row.outputTokens)}</td><td className="num">{costCell(row)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )) : null}
    </>
  );
}

/** The children as they are, or behind a closed "Show the table" when `folded`. */
function FoldedWhen({ folded, children }: { folded: boolean; children: ReactNode }) {
  if (!folded) return <>{children}</>;
  return (
    <details className="alerts-card ops-details cost-table-fold">
      <summary>Show the table</summary>
      <div className="alerts-body">{children}</div>
    </details>
  );
}

function CostPage() {
  const [by, setBy] = useState<OwnerUsageGroup>("service");
  const [from, setFrom] = useState(() => day(new Date(Date.now() - 29 * 86_400_000)));
  const [to, setTo] = useState(() => day(new Date()));
  const [trip, setTrip] = useState<{ id: string; label: string } | null>(null);
  const [user, setUser] = useState<{ id: string; label: string } | null>(null);
  const report = useQuery({
    queryKey: ["owner-usage", by, from, to, trip?.id ?? null, user?.id ?? null],
    // One row per day of a range up to 400 days, which is more than the server's default page of 100: ask for all of them, so the chart
    // never draws a later day as an empty one. The other groupings keep the default.
    queryFn: () => ownerApi.usage({ by, from, to, trip: trip?.id ?? null, user: user?.id ?? null, ...(by === "day" ? { limit: 400 } : {}) }),
    retry: false,
  });
  const prices = useQuery({ queryKey: ["owner-prices"], queryFn: ownerApi.prices });
  const data = report.data;
  const heading = { trip: "Trip", service: "Service", user: "User", model: "Model", day: "Day" }[by];
  // The day-by-day chart carries the same numbers as the day table, so the table folds away under it (at every width) until it is asked for.
  const chartShown = by === "day" && data !== undefined && data.rows.length > 0 && !data.truncated;

  return (
    <>
      <div className="page-title"><div><p className="eyebrow">Tokens and dollars, read-only</p><h1>Cost</h1></div></div>
      <AlertsSection />
      <div className="dashboard-nav owner-tabs" role="tablist" aria-label="Group by">
        {GROUP_TABS.map((tab) => (
          <button key={tab.by} role="tab" aria-selected={by === tab.by} className="text-button" onClick={() => setBy(tab.by)}>{tab.label}</button>
        ))}
      </div>
      <form className="compact-form cost-range" aria-label="Period" onSubmit={(event) => event.preventDefault()}>
        <label>From<input type="date" value={from} max={to} onChange={(event) => setFrom(event.target.value)} /></label>
        <label>To<input type="date" value={to} min={from} onChange={(event) => setTo(event.target.value)} /></label>
      </form>
      <p>
        <a className="text-button" href={ownerApi.usageCsvUrl({ by, from, to, trip: trip?.id ?? null, user: user?.id ?? null })} download>Download CSV</a>
        <span className="subtle"> of this slice: one row per group, then a TOTAL row, with where each cost comes from. An unknown cost is left empty, not 0.</span>
      </p>
      {(trip || user) && (
        <p>
          Inside {trip ? <>trip <strong>{trip.label}</strong> <button className="text-button" onClick={() => setTrip(null)}>clear</button></> : null}
          {trip && user ? " and " : null}
          {user ? <>user <strong>{user.label}</strong> <button className="text-button" onClick={() => setUser(null)}>clear</button></> : null}
        </p>
      )}
      {report.error ? <Notice>{describeOwnerError(report.error)}</Notice> : <Loading query={report} label="cost" />}
      {data && (
        <>
          {data.firstRecordedAt === null && (
            <Notice>Nothing has been recorded yet. The ledger fills only where <code>USAGE_LEDGER_ENABLED=1</code> is set (the relay, the api, the interview service and the worker, which reads the companions); until then every total here is zero calls.</Notice>
          )}
          <dl aria-label="Totals" style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
            <div><dt>Calls</dt><dd>{count(data.totals.calls)}</dd></div>
            <div><dt>Tokens in</dt><dd>{count(data.totals.inputTokens)}</dd></div>
            <div><dt>Tokens out</dt><dd>{count(data.totals.outputTokens)}</dd></div>
            <div><dt>Cost</dt><dd>{costCell(data.totals)}</dd></div>
          </dl>
          {costBreakdown(data.totals) && <p className="subtle">{costBreakdown(data.totals)}</p>}
          {data.totals.unpricedCalls > 0 && (
            <p className="subtle">
              {plural(data.totals.unpricedCalls, "call")} {data.totals.unpricedCalls === 1 ? "has" : "have"} no cost: the provider reported none and no price covers the model
              {data.unpricedModels.length > 0 && <>: {data.unpricedModels.map((m) => `${m.provider ?? "?"}/${m.model ?? "?"} (${m.calls})`).join(", ")}</>}.
            </p>
          )}
          {by === "day" && data.rows.length > 0 ? <CostChart from={from} to={to} rows={data.rows} truncated={data.truncated} /> : null}
          {data.rows.length === 0 ? <p>No calls in this period.</p> : (
            <FoldedWhen folded={chartShown}>
            <table className="owner-stack-table" aria-label={`Usage by ${heading.toLowerCase()}`}>
              <thead><tr><th>{heading}</th><th className="num">Calls</th><th className="num">Tokens in</th><th className="num">Tokens out</th><th className="num">Cost</th></tr></thead>
              <tbody>
                {data.rows.map((row) => {
                  const name = by === "day" && row.key ? dayLabel(row.key) : row.label ?? row.key ?? `unattributed ${by === "model" ? "(no model)" : by}`;
                  return (
                    <tr key={row.key ?? "unattributed"}>
                      <td className="stack-title">
                        {row.key !== null && by === "trip" ? <button className="text-button" onClick={() => { setTrip({ id: row.key!, label: name }); setBy("service"); }}>{name}</button>
                          : row.key !== null && by === "user" ? <button className="text-button" onClick={() => { setUser({ id: row.key!, label: name }); setBy("service"); }}>{name}</button>
                          : name}
                      </td>
                      <td className="num" data-label="Calls">{count(row.calls)}</td><td className="num" data-label="Tokens in">{count(row.inputTokens)}</td><td className="num" data-label="Tokens out">{count(row.outputTokens)}</td><td className="num" data-label="Cost"><span className="stack-value">{costCell(row)}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            </FoldedWhen>
          )}
          {data.truncated && <p className="subtle">Only the first rows are shown; the totals above cover every group.</p>}
        </>
      )}
      <CoverageSection from={from} to={to} trip={trip?.id ?? null} user={user?.id ?? null} />
      <h2>Prices</h2>
      <p className="subtle">
        The cost a provider reports on a call (OpenRouter and the Claude CLI do) is used as it is, and always wins. This table is only for
        providers that report none (the Codex CLI, web searches): dollars per million tokens, dated. A change adds a row; it never rewrites an
        earlier call, and it never changes a cost a provider reported.
      </p>
      <PriceForm />
      <Loading query={prices} label="prices" />
      {prices.data && (prices.data.prices.length === 0 ? <p>No prices set: a call whose provider reported no cost is unknown.</p> : (
        <table className="owner-stack-table" aria-label="Prices">
          <thead><tr><th>Model</th><th className="num">In</th><th className="num">Out</th><th>From</th></tr></thead>
          <tbody>
            {prices.data.prices.map((price) => (
              <tr key={`${price.provider}/${price.model}/${price.effectiveFrom}`}>
                <td className="stack-title">{price.provider}/{price.model}</td><td className="num" data-label="In">{Number(price.inputUsdPerMillion)}</td><td className="num" data-label="Out">{Number(price.outputUsdPerMillion)}</td><td data-label="From">{stamp(price.effectiveFrom)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </>
  );
}

/** Adds a dated price through `POST /v1/owner/prices`. Never edits one: a new start date adds a row. */
function PriceForm() {
  const queryClient = useQueryClient();
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [from, setFrom] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const today = day(new Date());
  const save = useMutation({
    // A price starts now unless the day picked is a LATER day (00:00 UTC of it): a price may not start in the past, because it would
    // reprice calls already recorded, so today or an earlier day (which the picker's `min` already prevents) sends no date at all.
    mutationFn: () => ownerApi.setPrice({
      provider: provider.trim(), model: model.trim(), input: input.trim(), output: output.trim(),
      ...(from && from > today ? { from } : {}),
    }),
    onSuccess: (result) => {
      setSaved(`${result.price.provider}/${result.price.model} from ${stamp(result.price.effectiveFrom)}`);
      setError(null); setModel(""); setInput(""); setOutput(""); setFrom("");
      // A new price changes what past calls cost, so every report is stale, not just the list.
      void queryClient.invalidateQueries({ queryKey: ["owner-prices"] });
      void queryClient.invalidateQueries({ queryKey: ["owner-usage"] });
    },
    onError: (failure) => { setSaved(null); setError(describeOwnerError(failure)); },
  });
  return (
    <form className="compact-form" aria-label="Set a price" onSubmit={(event) => { event.preventDefault(); save.mutate(); }}>
      <label>Provider (runner)<input required maxLength={40} value={provider} onChange={(event) => setProvider(event.target.value)} placeholder="claude" /></label>
      <label>Model<input required maxLength={100} value={model} onChange={(event) => setModel(event.target.value)} /></label>
      <label>Input, $ per million tokens<input required inputMode="decimal" value={input} onChange={(event) => setInput(event.target.value)} /></label>
      <label>Output, $ per million tokens<input required inputMode="decimal" value={output} onChange={(event) => setOutput(event.target.value)} /></label>
      <label>Starts on (empty or today means now; not earlier)<input type="date" min={today} value={from} onChange={(event) => setFrom(event.target.value)} /></label>
      {error && <Notice>{error}</Notice>}
      {saved && <p role="status">Price added: {saved}.</p>}
      <button className="button wide" disabled={save.isPending}>Add price</button>
    </form>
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
        <table className="owner-stack-table" aria-label="API keys">
          <thead><tr><th>Name</th><th>Scope</th><th>Starts with</th><th>Created</th><th>Last used</th><th /></tr></thead>
          <tbody>
            {rows.map((key) => (
              <tr key={key.id}>
                <td className="stack-title">{key.name}</td><td data-label="Scope">{key.scope}</td><td data-label="Starts with"><code>{key.prefix}…</code></td><td data-label="Created">{stamp(key.createdAt)}</td><td data-label="Last used">{stamp(key.lastUsedAt)}</td>
                <td className="stack-action">{key.revokedAt ? "revoked" : <button className="text-button" onClick={() => revoke.mutate(key.id)}>Revoke</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
    </>
  );
}
