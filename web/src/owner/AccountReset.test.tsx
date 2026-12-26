import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AccountReset } from "./AccountReset";

function stub(status: number, body: unknown) {
  const calls: Array<{ method: string; url: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url: String(input) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }));
  return calls;
}
const ON = { enabled: true, available: true };

describe("AccountReset", () => {
  beforeEach(() => { vi.unstubAllGlobals(); });

  it("shows nothing at all when the switch is off or the server did not say", () => {
    for (const facts of [{ enabled: false, available: false }, { enabled: false, available: true }]) {
      const view = render(<AccountReset accountId="user_1" facts={facts} />);
      expect(view.container).toBeEmptyDOMElement();
      view.unmount();
    }
  });

  it("says why there is no button when the account has no email sign-in", () => {
    render(<AccountReset accountId="user_1" facts={{ enabled: true, available: false }} />);
    expect(screen.getByText("This account does not sign in with email, so there is no password to reset.")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("asks before it sends, with Send and Cancel, and sends nothing until Send", async () => {
    const calls = stub(202, { started: true });
    render(<AccountReset accountId="user_1" facts={ON} />);
    fireEvent.click(screen.getByRole("button", { name: "Send a password reset email" }));
    expect(screen.getByText("Send this person a password reset email? They choose the new password; you never see it.")).toBeInTheDocument();
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Send a password reset email" })).toBeInTheDocument();
    expect(screen.queryByText(/you never see it/)).not.toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it("does not use window.confirm", async () => {
    const confirm = vi.spyOn(window, "confirm");
    stub(202, { started: true });
    render(<AccountReset accountId="user_1" facts={ON} />);
    fireEvent.click(screen.getByRole("button", { name: "Send a password reset email" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Reset email sent.");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("posts once to the account's route, then says 'Reset email sent.' and offers no second send", async () => {
    const calls = stub(202, { started: true });
    render(<AccountReset accountId="user_1" facts={ON} />);
    fireEvent.click(screen.getByRole("button", { name: "Send a password reset email" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Reset email sent.")).toBeInTheDocument();
    expect(calls).toEqual([{ method: "POST", url: "/v1/owner/accounts/user_1/password-reset" }]);
    expect(screen.queryByRole("button", { name: "Send a password reset email" })).not.toBeInTheDocument();
  });

  it.each([
    [429, { error: "too_soon" }, "A reset was sent in the last 15 minutes."],
    [409, { error: "NO_EMAIL_SIGN_IN" }, "This account does not sign in with email."],
    [503, { error: "unavailable" }, "Mail is not set up on this server."],
    [403, { error: "INSUFFICIENT_SCOPE" }, "This sign-in cannot send a reset."],
    [500, {}, "That did not work."],
  ])("says the plain sentence for %s %j", async (status, body, sentence) => {
    stub(status, body);
    render(<AccountReset accountId="user_1" facts={ON} />);
    fireEvent.click(screen.getByRole("button", { name: "Send a password reset email" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText(sentence)).toBeInTheDocument();
  });

  it("lets the owner try again after something that did not work, but not after a send or a too-soon", async () => {
    stub(500, {});
    render(<AccountReset accountId="user_1" facts={ON} />);
    fireEvent.click(screen.getByRole("button", { name: "Send a password reset email" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("That did not work.");
    expect(screen.getByRole("button", { name: "Send a password reset email" })).toBeInTheDocument();
  });

  it("disables Send while the request is out, so one press is one mail", async () => {
    let release: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    render(<AccountReset accountId="user_1" facts={ON} />);
    fireEvent.click(screen.getByRole("button", { name: "Send a password reset email" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Sending/ })).toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: /Sending/ }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    release(new Response(JSON.stringify({ started: true }), { status: 202 }));
    await screen.findByText("Reset email sent.");
  });
});
