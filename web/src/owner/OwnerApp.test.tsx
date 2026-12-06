import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";

type Handler = (method: string, url: string, body: Record<string, unknown> | null, headers: Headers) => Response | Promise<Response>;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function stub(handler: Handler) {
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null; headers: Headers }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null, headers: new Headers(init?.headers) };
    calls.push(call);
    return handler(call.method, call.url, call.body, call.headers);
  }));
  return calls;
}
function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[path]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };

describe("the owner dashboard pages", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=; Max-Age=0; Path=/"; });

  it("is the ordinary not-found page where the API says there is no owner surface (any other host)", async () => {
    stub(() => json({ message: "Route GET:/v1/owner/session not found" }, 404));
    renderAt("/owner/login");
    expect(await screen.findByText(/isn't on the route/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
  });

  it("sends a signed-out visitor to sign-in, which asks for user name, password and a code, and shows a refusal without keeping anything", async () => {
    const calls = stub((method, url) => {
      if (url === "/v1/owner/session") return json({ error: "AUTHENTICATION_REQUIRED" }, 401);
      if (url === "/v1/owner/auth/login") return json({ error: "INVALID_CREDENTIALS" }, 401);
      return json({}, 404);
    });
    renderAt("/owner/accounts");
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/user name/i), { target: { value: "dror" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct horse battery" } });
    fireEvent.change(screen.getByLabelText(/code from your authenticator/i), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/did not work/i);
    const login = calls.find((call) => call.url === "/v1/owner/auth/login")!;
    expect(login.body).toEqual({ username: "dror", password: "correct horse battery", code: "123456" });
    expect(login.headers.get("content-type")).toBe("application/json");
    expect(sessionStorage.length + localStorage.length).toBe(0);
    expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("correct horse battery");
  });

  it("a recovery code is sent as recoveryCode, not code", async () => {
    const calls = stub((_m, url) => url === "/v1/owner/session" ? json({}, 401) : json({ error: "INVALID_CREDENTIALS" }, 401));
    renderAt("/owner/login");
    fireEvent.click(await screen.findByRole("button", { name: /recovery code instead/i }));
    fireEvent.change(screen.getByLabelText(/user name/i), { target: { value: "dror" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "pw" } });
    fireEvent.change(screen.getByLabelText("Recovery code"), { target: { value: "ABCD-EFGH-JKLM" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(calls.some((call) => call.url === "/v1/owner/auth/login")).toBe(true));
    expect(calls.find((call) => call.url === "/v1/owner/auth/login")!.body).toEqual({ username: "dror", password: "pw", recoveryCode: "ABCD-EFGH-JKLM" });
  });

  it("sign-in never moves the page to enrolment by itself: a refusal stays on sign-in, and the way to enrolment is always on offer", async () => {
    stub((_m, url) => url === "/v1/owner/session" ? json({}, 401) : json({ error: "INVALID_CREDENTIALS" }, 401));
    renderAt("/owner/login");
    fireEvent.change(await screen.findByLabelText(/user name/i), { target: { value: "dror" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "a long enough password" } });
    fireEvent.change(screen.getByLabelText(/code from your authenticator/i), { target: { value: "000000" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/did not work/i);
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /first time here/i })).toHaveAttribute("href", "/owner/enrol");
  });

  it("first sign-in: the sign-in page's own link leads to the setup page with a QR code and the key, then the recovery codes once", async () => {
    let signedIn = false;
    const calls = stub((method, url) => {
      if (url === "/v1/owner/session") return signedIn ? json(SESSION) : json({}, 401);
      if (url === "/v1/owner/auth/enrol/start") return json({ secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", otpauthUri: "otpauth://totp/Kinerary%20owner:dror?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Kinerary%20owner" });
      if (url === "/v1/owner/auth/enrol/confirm") { signedIn = true; return json({ owner: SESSION.owner, recoveryCodes: ["AAAA-BBBB-CCCC", "DDDD-EEEE-FFFF"] }); }
      if (url.startsWith("/v1/owner/accounts")) return json({ accounts: [] });
      return json({}, 404);
    });
    renderAt("/owner/login");
    fireEvent.click(await screen.findByRole("link", { name: /first time here/i }));
    expect(await screen.findByRole("heading", { name: /set up your authenticator/i })).toBeInTheDocument();
    // Nothing is carried over from sign-in: the user name, the password and the one-time code the operator printed are typed here.
    expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("");
    fireEvent.change(screen.getByLabelText(/user name/i), { target: { value: "dror" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "a long enough password" } });
    fireEvent.change(screen.getByLabelText(/enrolment code/i), { target: { value: "ABCD-EFGH-JKLM-NPQR-STUV" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("img", { name: /authenticator setup code/i })).toBeInTheDocument();
    expect(screen.getByLabelText("Setup key")).toHaveTextContent("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP");
    expect(calls.find((call) => call.url === "/v1/owner/auth/enrol/start")!.body).toEqual({ username: "dror", password: "a long enough password", enrolmentToken: "ABCD-EFGH-JKLM-NPQR-STUV" });
    fireEvent.change(screen.getByLabelText(/six-digit code/i), { target: { value: "654321" } });
    fireEvent.click(screen.getByRole("button", { name: /turn on and sign in/i }));
    expect(await screen.findByRole("heading", { name: /save your recovery codes/i })).toBeInTheDocument();
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["AAAA-BBBB-CCCC", "DDDD-EEEE-FFFF"]);
    fireEvent.click(screen.getByRole("button", { name: /i have saved them/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Accounts" })).toBeInTheDocument());
    expect(screen.queryByText("AAAA-BBBB-CCCC")).not.toBeInTheDocument();
  });

  it("lists accounts with their counts, opens one account with its trips, and lists every trip with its channels", async () => {
    stub((_m, url) => {
      if (url === "/v1/owner/session") return json(SESSION);
      if (url.startsWith("/v1/owner/accounts?")) return json({ accounts: [{ id: "user_abcdefgh", displayName: "Dana", createdAt: "2026-11-01T10:00:00Z", tripCount: 2, activeTripCount: 1, lastActivityAt: "2026-12-01T10:00:00Z" }] });
      if (url === "/v1/owner/accounts/user_abcdefgh") return json({ id: "user_abcdefgh", displayName: "Dana", createdAt: "2026-11-01T10:00:00Z", tripCount: 2, activeTripCount: 1, lastActivityAt: "2026-12-01T10:00:00Z", trips: [{ id: "trip_1", slug: "alsace-2026", state: "ready_private", active: true, role: "owner", lastActivityAt: null }] });
      if (url.startsWith("/v1/owner/trips")) return json({ trips: [{ id: "trip_1", slug: "alsace-2026", state: "ready_private", active: true, owner: { id: "user_abcdefgh", displayName: "Dana" }, memberCount: 4, lastActivityAt: "2026-12-01T10:00:00Z", channels: ["telegram", "web"] }] });
      return json({}, 404);
    });
    renderAt("/owner/accounts");
    const row = (await screen.findByRole("link", { name: "Dana" })).closest("tr")!;
    expect(within(row).getAllByRole("cell").map((cell) => cell.textContent).slice(2, 4)).toEqual(["2", "1"]);
    fireEvent.click(within(row).getByRole("link", { name: "Dana" }));
    expect(await screen.findByText("alsace-2026")).toBeInTheDocument();
    expect(screen.getByText(/ready_private \(active\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Trips" }));
    expect(await screen.findByText("telegram, web")).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "4" })).toBeInTheDocument();
  });

  it("cost: totals and rows for a group, an unpriced group is `unknown` and never $0, and a trip row narrows the report to that trip", async () => {
    const measures = { okCalls: 0, fallbackCalls: 0, totalTokens: 0, noTokenCalls: 0 };
    const usage = {
      by: "service", range: { from: "2026-12-01", to: "2026-12-04" }, filters: { trip: null, user: null, service: null }, truncated: false,
      unpricedModels: [{ provider: "claude", model: "model-b", calls: 3 }], firstRecordedAt: "2026-12-01T10:00:00Z",
      totals: { ...measures, calls: 12, inputTokens: 4500, outputTokens: 900, costUsd: "1.250000", unpricedCalls: 3 },
      rows: [
        { ...measures, key: "relay.interpret", label: null, calls: 9, inputTokens: 4000, outputTokens: 800, costUsd: "1.250000", unpricedCalls: 0 },
        { ...measures, key: "relay.vision", label: null, calls: 3, inputTokens: 500, outputTokens: 100, costUsd: null, unpricedCalls: 3 },
      ],
    };
    const tripReport = {
      ...usage, by: "trip",
      rows: [
        { ...measures, key: "trip_abcdefgh1", label: "alsace-2026", calls: 12, inputTokens: 4500, outputTokens: 900, costUsd: "1.250000", unpricedCalls: 3 },
        { ...measures, key: null, label: null, calls: 2, inputTokens: 0, outputTokens: 0, costUsd: null, unpricedCalls: 2 },
      ],
    };
    const calls = stub((_m, url) => {
      if (url === "/v1/owner/session") return json(SESSION);
      if (url.startsWith("/v1/owner/usage?")) return json(new URL(url, "https://x.test").searchParams.get("by") === "trip" ? tripReport : usage);
      if (url === "/v1/owner/prices") return json({ prices: [{ provider: "claude", model: "model-a", effectiveFrom: "2026-12-01T00:00:00Z", inputUsdPerMillion: "3.000000", outputUsdPerMillion: "15.000000", setBy: "operator:cli" }] });
      return json({}, 404);
    });
    renderAt("/owner/cost");
    const dl = await screen.findByLabelText("Totals");
    expect(within(dl).getByText("12")).toBeInTheDocument();
    expect(within(dl).getByText(/\$1\.25/)).toBeInTheDocument();
    expect(within(dl).getByText(/\+ 3 unknown/)).toBeInTheDocument();
    expect(screen.getByText(/claude\/model-b \(3\)/)).toBeInTheDocument();
    // The group whose calls could not be priced reads "unknown", and no cell says $0.
    const visionRow = screen.getByText("relay.vision").closest("tr")!;
    expect(within(visionRow).getAllByRole("cell").at(-1)).toHaveTextContent("unknown");
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
    expect(await screen.findByText("claude/model-a")).toBeInTheDocument();
    // Narrow to a trip: tab, click the trip's name, and the next request carries it.
    fireEvent.click(screen.getByRole("tab", { name: "By trip" }));
    expect(await screen.findByText("unattributed trip")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "alsace-2026" }));
    await waitFor(() => expect(calls.some((call) => call.url.includes("trip=trip_abcdefgh1"))).toBe(true));
    expect(await screen.findByText(/Inside/)).toBeInTheDocument();
    // Every request on this page is a read.
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("cost: Download CSV is a link to the same slice (AC-8: the page's action is an API action), follows the tab, the dates and a narrowed trip, and is never a fetch", async () => {
    const measures = { okCalls: 0, fallbackCalls: 0, totalTokens: 0, noTokenCalls: 0 };
    const report = (by: string) => ({
      by, range: { from: "2026-12-01", to: "2026-12-04" }, filters: { trip: null, user: null, service: null }, truncated: false, unpricedModels: [], firstRecordedAt: "2026-12-01T10:00:00Z",
      totals: { ...measures, calls: 1, inputTokens: 1, outputTokens: 1, costUsd: "0.5", unpricedCalls: 0 },
      rows: [{ ...measures, key: by === "trip" ? "trip_abcdefgh1" : "relay.judge", label: by === "trip" ? "alsace-2026" : null, calls: 1, inputTokens: 1, outputTokens: 1, costUsd: "0.5", unpricedCalls: 0 }],
    });
    const calls = stub((_m, url) => {
      if (url === "/v1/owner/session") return json(SESSION);
      if (url.startsWith("/v1/owner/usage?")) return json(report(new URL(url, "https://x.test").searchParams.get("by") ?? "service"));
      if (url === "/v1/owner/prices") return json({ prices: [] });
      return json({}, 404);
    });
    renderAt("/owner/cost");
    await screen.findByLabelText("Totals");
    const link = () => screen.getByRole("link", { name: "Download CSV" }) as HTMLAnchorElement;
    const params = () => new URL(link().getAttribute("href")!, "https://x.test");
    expect(params().pathname).toBe("/v1/owner/usage.csv");
    expect(params().searchParams.get("by")).toBe("service");
    expect(params().searchParams.get("from")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(params().searchParams.get("trip")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "By trip" }));
    await waitFor(() => expect(params().searchParams.get("by")).toBe("trip"));
    fireEvent.click(await screen.findByRole("button", { name: "alsace-2026" }));
    await waitFor(() => expect(params().searchParams.get("trip")).toBe("trip_abcdefgh1"));
    expect(params().searchParams.get("by")).toBe("service");
    expect(link()).toHaveAttribute("download");
    expect(screen.getByText(/An unknown cost is left empty, not 0/)).toBeInTheDocument();
    // Following a link is the browser's: the page itself never fetched the file, and every request it made is a read.
    expect(calls.some((call) => call.url.includes("usage.csv"))).toBe(false);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("cost: the price form posts a dated price with the CSRF header, then reloads the list and the report; a refusal is shown in words", async () => {
    document.cookie = "kit_owner_csrf=csrf-price; Path=/";
    let prices: Array<Record<string, unknown>> = [];
    let usageCalls = 0;
    const calls = stub((method, url, requestBody) => {
      if (url === "/v1/owner/session") return json(SESSION);
      if (url.startsWith("/v1/owner/usage?")) {
        usageCalls += 1;
        return json({
          by: "service", range: { from: "2026-12-01", to: "2026-12-04" }, filters: { trip: null, user: null, service: null }, truncated: false, unpricedModels: [], firstRecordedAt: "2026-12-01T10:00:00Z",
          totals: { calls: 0, okCalls: 0, fallbackCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, noTokenCalls: 0, costUsd: null, unpricedCalls: 0 }, rows: [],
        });
      }
      if (url === "/v1/owner/prices" && method === "GET") return json({ prices });
      if (url === "/v1/owner/prices" && method === "POST") {
        const body = requestBody ?? {};
        if (body.model === "taken") return json({ error: "PRICE_EXISTS" }, 409);
        prices = [{ provider: body.provider, model: body.model, effectiveFrom: "2026-12-05T00:00:00Z", inputUsdPerMillion: "3.000000", outputUsdPerMillion: "15.000000", setBy: "owner:ownr_1" }];
        return json({ price: prices[0] }, 201);
      }
      return json({}, 404);
    });
    renderAt("/owner/cost");
    await screen.findByLabelText("Totals");
    const form = screen.getByRole("form", { name: "Set a price" });
    const fill = (label: RegExp, value: string) => fireEvent.change(within(form).getByLabelText(label), { target: { value } });
    fill(/provider/i, "claude"); fill(/^model/i, "model-z"); fill(/^input/i, "3"); fill(/^output/i, "15"); fill(/starts on/i, "2099-06-01");
    const usageBefore = usageCalls;
    fireEvent.click(within(form).getByRole("button", { name: "Add price" }));
    expect(await screen.findByText(/Price added: claude\/model-z/)).toBeInTheDocument();
    const post = calls.find((call) => call.method === "POST")!;
    expect(post.url).toBe("/v1/owner/prices");
    expect(post.body).toEqual({ provider: "claude", model: "model-z", input: "3", output: "15", from: "2099-06-01" });
    expect(post.headers.get("x-csrf-token")).toBe("csrf-price");
    expect(await screen.findByText("claude/model-z")).toBeInTheDocument();
    await waitFor(() => expect(usageCalls).toBeGreaterThan(usageBefore));
    fill(/^model/i, "taken"); fill(/^input/i, "1"); fill(/^output/i, "1");
    fireEvent.click(within(form).getByRole("button", { name: "Add price" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/already starts at that instant/i);
    // A price cannot start in the past: the picker's minimum is today, and today (or earlier) sends NO date, which the API reads as now.
    const today = new Date().toISOString().slice(0, 10);
    expect(within(form).getByLabelText(/starts on/i)).toHaveAttribute("min", today);
    fill(/^model/i, "model-y"); fill(/starts on/i, today);
    fireEvent.click(within(form).getByRole("button", { name: "Add price" }));
    await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(3));
    expect(calls.filter((call) => call.method === "POST")[2]!.body).toEqual({ provider: "claude", model: "model-y", input: "1", output: "1" });
    fill(/^model/i, "model-x"); fill(/^input/i, "1"); fill(/^output/i, "1"); fill(/starts on/i, "2020-01-01");
    fireEvent.click(within(form).getByRole("button", { name: "Add price" }));
    // An earlier day is refused by the form itself: nothing is sent.
    expect((within(form).getByLabelText(/starts on/i) as HTMLInputElement).validity.rangeUnderflow).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(3);
  });

  it("cost: dollars come from the exact decimal string, not a float, so a huge or tiny total is not rounded wrongly", async () => {
    const measures = { okCalls: 0, fallbackCalls: 0, totalTokens: 0, noTokenCalls: 0, calls: 1, inputTokens: 1, outputTokens: 1, unpricedCalls: 0 };
    stub((_m, url) => {
      if (url === "/v1/owner/session") return json(SESSION);
      if (url.startsWith("/v1/owner/usage?")) {
        return json({
          by: "service", range: { from: "2026-12-01", to: "2026-12-04" }, filters: { trip: null, user: null, service: null }, truncated: false, unpricedModels: [], firstRecordedAt: "2026-12-01T10:00:00Z",
          totals: { ...measures, calls: 4, costUsd: "123456789012345678.129999" },
          rows: [
            { ...measures, key: "a", label: null, costUsd: "0.016000000000000000" },
            { ...measures, key: "b", label: null, costUsd: "162.664999" },
            { ...measures, key: "c", label: null, costUsd: "0.000040" },
            { ...measures, key: "d", label: null, costUsd: "1234.505" },
          ],
        });
      }
      if (url === "/v1/owner/prices") return json({ prices: [] });
      return json({}, 404);
    });
    renderAt("/owner/cost");
    expect(await screen.findByLabelText("Totals")).toHaveTextContent("$123,456,789,012,345,678.13");
    const cellOf = (key: string) => within(screen.getByText(key).closest("tr")!).getAllByRole("cell").at(-1)!;
    expect(cellOf("a")).toHaveTextContent(/^\$0\.016$/);
    expect(cellOf("b")).toHaveTextContent(/^\$162\.66$/);
    expect(cellOf("c")).toHaveTextContent(/^<\$0\.0001$/); // a real cost too small for four places is never shown as $0.00
    expect(cellOf("d")).toHaveTextContent(/^\$1,234\.51$/);
  });

  it("cost: an empty ledger says nothing has been recorded and how it is switched on, instead of showing a quiet zero", async () => {
    stub((_m, url) => {
      if (url === "/v1/owner/session") return json(SESSION);
      if (url.startsWith("/v1/owner/usage?")) {
        return json({
          by: "service", range: { from: "2026-12-01", to: "2026-12-04" }, filters: { trip: null, user: null, service: null }, truncated: false, unpricedModels: [], firstRecordedAt: null,
          totals: { calls: 0, okCalls: 0, fallbackCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, noTokenCalls: 0, costUsd: null, unpricedCalls: 0 }, rows: [],
        });
      }
      if (url === "/v1/owner/prices") return json({ prices: [] });
      return json({}, 404);
    });
    renderAt("/owner/cost");
    expect(await screen.findByRole("alert")).toHaveTextContent(/Nothing has been recorded yet/);
    expect(screen.getByLabelText("Totals")).toHaveTextContent("unknown");
    expect(await screen.findByText(/No prices set/)).toBeInTheDocument();
  });

  it("cost: a total says where it comes from (reported, estimated, from the price table or mixed), how many calls are unknown, and that the provider's cost wins over the price table", async () => {
    const base = { okCalls: 0, fallbackCalls: 0, totalTokens: 0, noTokenCalls: 0, inputTokens: 1, outputTokens: 1 };
    stub((_m, url) => {
      if (url === "/v1/owner/session") return json(SESSION);
      if (url.startsWith("/v1/owner/usage?")) {
        return json({
          by: "service", range: { from: "2026-12-01", to: "2026-12-04" }, filters: { trip: null, user: null, service: null }, truncated: false,
          unpricedModels: [{ provider: "codex", model: "model-x", calls: 2 }], firstRecordedAt: "2026-12-01T10:00:00Z",
          totals: { ...base, calls: 20, costUsd: "3.500000", costSource: "mixed", reportedCalls: 10, estimatedCalls: 5, computedCalls: 3, unpricedCalls: 2 },
          rows: [
            { ...base, key: "relay.interpret", label: null, calls: 10, costUsd: "2.000000", costSource: "reported", reportedCalls: 10, estimatedCalls: 0, computedCalls: 0, unpricedCalls: 0 },
            { ...base, key: "companion", label: null, calls: 5, costUsd: "1.000000", costSource: "estimated", reportedCalls: 0, estimatedCalls: 5, computedCalls: 0, unpricedCalls: 0 },
            { ...base, key: "relay.vision", label: null, calls: 5, costUsd: "0.500000", costSource: "mixed", reportedCalls: 0, estimatedCalls: 0, computedCalls: 3, unpricedCalls: 2 },
            { ...base, key: "relay.judge", label: null, calls: 2, costUsd: "0.100000", costSource: "computed", reportedCalls: 0, estimatedCalls: 0, computedCalls: 2, unpricedCalls: 0 },
          ],
        });
      }
      if (url === "/v1/owner/prices") return json({ prices: [] });
      return json({}, 404);
    });
    renderAt("/owner/cost");
    const dl = await screen.findByLabelText("Totals");
    expect(dl).toHaveTextContent(/\$3\.50\s*mixed\s*\+ 2 unknown/);
    expect(screen.getByText("Of 20 calls: 10 reported by the provider, 5 estimated, 3 worked out from the price table, 2 unknown.")).toBeInTheDocument();
    const cell = (key: string) => within(screen.getByText(key).closest("tr")!).getAllByRole("cell").at(-1)!;
    expect(cell("relay.interpret")).toHaveTextContent(/^\$2\.00\s*reported$/);
    expect(cell("companion")).toHaveTextContent(/^\$1\.00\s*estimated$/);
    expect(cell("relay.judge")).toHaveTextContent(/^\$0\.10\s*from prices$/);
    expect(cell("relay.vision")).toHaveTextContent(/^\$0\.50\s*mixed\s*\+ 2 unknown$/);
    expect(screen.getByText(/codex\/model-x \(2\)/)).toBeInTheDocument();
    // The price form's help text says the provider's cost wins and the table is the fallback.
    expect(screen.getByText(/reports on a call.*is used as it is, and always wins.*only for providers that report none/s)).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
  });

  it("API keys: a new key is shown once with a warning, is not in the list afterwards, and revoking sends the CSRF header", async () => {
    document.cookie = "kit_owner_csrf=csrf-token-value; Path=/";
    let keys: Array<Record<string, unknown>> = [];
    const calls = stub((method, url) => {
      if (url === "/v1/owner/session") return json(SESSION);
      if (url === "/v1/owner/keys" && method === "GET") return json({ keys });
      if (url === "/v1/owner/keys" && method === "POST") {
        keys = [{ id: "okey_1", name: "nightly", scope: "read", prefix: "kok_AbCdEf", createdAt: "2026-12-04T10:00:00Z", lastUsedAt: null, revokedAt: null }];
        return json({ key: keys[0], secret: "kok_THE-WHOLE-SECRET-SHOWN-ONCE" }, 201);
      }
      if (url === "/v1/owner/keys/okey_1" && method === "DELETE") { keys = [{ ...keys[0], revokedAt: "2026-12-04T11:00:00Z" }]; return json({ ok: true }); }
      return json({}, 404);
    });
    renderAt("/owner/keys");
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "nightly" } });
    fireEvent.click(screen.getByRole("button", { name: /create key/i }));
    expect(await screen.findByLabelText("New key")).toHaveTextContent("kok_THE-WHOLE-SECRET-SHOWN-ONCE");
    expect(screen.getByText(/will not be shown again/i)).toBeInTheDocument();
    const post = calls.find((call) => call.method === "POST" && call.url === "/v1/owner/keys")!;
    expect(post.body).toEqual({ name: "nightly", scope: "read" });
    expect(post.headers.get("x-csrf-token")).toBe("csrf-token-value");
    fireEvent.click(screen.getByRole("button", { name: /i have copied it/i }));
    expect(screen.queryByText(/THE-WHOLE-SECRET/)).not.toBeInTheDocument();
    expect(await screen.findByText("kok_AbCdEf…")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    expect(await screen.findByText("revoked")).toBeInTheDocument();
    expect(calls.find((call) => call.method === "DELETE")!.headers.get("x-csrf-token")).toBe("csrf-token-value");
  });
});
