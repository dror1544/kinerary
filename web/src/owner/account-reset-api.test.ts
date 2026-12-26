import { beforeEach, describe, expect, it, vi } from "vitest";
import { readPasswordReset, RESET_WORDS, sendPasswordReset } from "./account-reset-api";

function stub(status: number, body: unknown) {
  const calls: Array<{ method: string; url: string; body: string | null; headers: Headers }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url: String(input), body: init?.body ? String(init.body) : null, headers: new Headers(init?.headers) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }));
  return calls;
}

describe("readPasswordReset", () => {
  it("is on only when the server says enabled is exactly true, and available only when it says so too", () => {
    expect(readPasswordReset({ passwordReset: { enabled: true, available: true } })).toEqual({ enabled: true, available: true });
    expect(readPasswordReset({ passwordReset: { enabled: true, available: false } })).toEqual({ enabled: true, available: false });
    expect(readPasswordReset({ passwordReset: { enabled: false, available: true } })).toEqual({ enabled: false, available: false });
  });

  it("reads a missing, malformed or older answer as off, so the page shows nothing", () => {
    for (const raw of [{}, null, "x", { passwordReset: null }, { passwordReset: "yes" }, { passwordReset: { enabled: "true", available: true } }, { passwordReset: { available: true } }]) {
      expect(readPasswordReset(raw)).toEqual({ enabled: false, available: false });
    }
  });
});

describe("sendPasswordReset", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=tok; Path=/"; });

  it("posts to the account's reset route with the CSRF header and no body, and reads 202 started as sent", async () => {
    const calls = stub(202, { started: true });
    await expect(sendPasswordReset("user_abc")).resolves.toBe("sent");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", url: "/v1/owner/accounts/user_abc/password-reset", body: null });
    expect(calls[0]!.headers.get("X-CSRF-Token")).toBe("tok");
  });

  it("encodes the account id in the path", async () => {
    const calls = stub(202, { started: true });
    await sendPasswordReset("a/b c");
    expect(calls[0]!.url).toBe("/v1/owner/accounts/a%2Fb%20c/password-reset");
  });

  it("does not call a 2xx without started: true a success", async () => {
    stub(202, {});
    await expect(sendPasswordReset("user_abc")).resolves.toBe("failed");
  });

  it.each([
    [409, { error: "NO_EMAIL_SIGN_IN" }, "no_email"],
    [429, { error: "too_soon" }, "too_soon"],
    [429, { error: "RATE_LIMITED" }, "failed"],
    [503, { error: "unavailable" }, "unavailable"],
    [401, { error: "AUTHENTICATION_REQUIRED" }, "forbidden"],
    [403, { error: "INSUFFICIENT_SCOPE" }, "forbidden"],
    [403, { error: "CSRF_INVALID" }, "stale"],
    [403, { error: "ORIGIN_INVALID" }, "stale"],
    [404, { message: "no" }, "failed"],
    [500, {}, "failed"],
  ])("reads %s %j as %s", async (status, body, outcome) => {
    stub(status, body);
    await expect(sendPasswordReset("user_abc")).resolves.toBe(outcome);
  });

  it("reads a network failure as failed instead of throwing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    await expect(sendPasswordReset("user_abc")).resolves.toBe("failed");
  });
});

describe("the sentences", () => {
  it("are the plain words the owner reads, one per outcome, with no exclamation mark and no address", () => {
    expect(RESET_WORDS.sent).toBe("Reset email sent.");
    expect(RESET_WORDS.too_soon).toBe("A reset was sent in the last 15 minutes.");
    expect(RESET_WORDS.no_email).toBe("This account does not sign in with email.");
    expect(RESET_WORDS.unavailable).toBe("Mail is not set up on this server.");
    expect(RESET_WORDS.forbidden).toBe("This sign-in cannot send a reset.");
    expect(RESET_WORDS.failed).toBe("That did not work.");
    for (const text of Object.values(RESET_WORDS)) expect(text).not.toMatch(/!|@/);
  });
});
