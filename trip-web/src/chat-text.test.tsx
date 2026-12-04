/**
 * chat-text.tsx — a chat message's text with its web addresses tappable and copyable. The text is still drawn as TEXT: only an
 * http(s) address becomes a link, and nothing else in a message is ever read as markup.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatText, splitLinks } from "./chat-text";

afterEach(cleanup);

describe("splitLinks", () => {
  it("finds http and https addresses and leaves the rest as text", () => {
    expect(splitLinks("The site: https://trip.example.org/plan and more")).toEqual([
      { kind: "text", text: "The site: " },
      { kind: "link", text: "https://trip.example.org/plan", href: "https://trip.example.org/plan" },
      { kind: "text", text: " and more" },
    ]);
  });

  it("keeps sentence punctuation and a closing bracket out of the address", () => {
    const parts = splitLinks("Museum (https://museum.example.fr/tickets). Open at 9, https://a.example.com/x?y=1!");
    expect(parts.filter((p) => p.kind === "link").map((p) => p.text)).toEqual(["https://museum.example.fr/tickets", "https://a.example.com/x?y=1"]);
    expect(parts.map((p) => p.text).join("")).toBe("Museum (https://museum.example.fr/tickets). Open at 9, https://a.example.com/x?y=1!");
  });

  it("keeps a bracket that belongs to the address", () => {
    const [, link] = splitLinks("see https://en.example.org/wiki/Colmar_(France) now");
    expect(link).toMatchObject({ kind: "link", text: "https://en.example.org/wiki/Colmar_(France)" });
  });

  it("makes a www. address a link to https", () => {
    expect(splitLinks("www.example.com/menu")).toEqual([{ kind: "link", text: "www.example.com/menu", href: "https://www.example.com/menu" }]);
  });

  it("never links a script, data or other scheme, and never an address with a user name in it", () => {
    for (const text of ["javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "https://user:pw@evil.example/"]) {
      expect(splitLinks(text).some((p) => p.kind === "link")).toBe(false);
    }
  });

  it("finds an address inside Hebrew text", () => {
    const parts = splitLinks("האתר שלנו: https://trip.example.org/he ותודה");
    expect(parts.find((p) => p.kind === "link")).toMatchObject({ href: "https://trip.example.org/he" });
  });
});

describe("<ChatText>", () => {
  it("draws the address as a link that opens in a new tab, and the rest as plain text", () => {
    render(<ChatText text={"Book here: https://tickets.example.com/x <b>not bold</b>"} lang="en" />);
    const link = screen.getByRole("link", { name: "https://tickets.example.com/x" });
    expect(link.getAttribute("href")).toBe("https://tickets.example.com/x");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(document.querySelector("b")).toBeNull();
    expect(screen.getByText(/not bold/).textContent).toContain("<b>not bold</b>");
  });

  it("puts a copy button beside each address that copies exactly that address", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<ChatText text={"Site https://trip.example.org/a and https://trip.example.org/b"} lang="he" />);
    const buttons = screen.getAllByRole("button", { name: "העתקת הקישור" });
    expect(buttons).toHaveLength(2);
    await act(async () => { fireEvent.click(buttons[1]); });
    expect(writeText).toHaveBeenCalledWith("https://trip.example.org/b");
    expect(screen.getByRole("button", { name: "הקישור הועתק" })).toBeTruthy();
  });

  it("a text with no address is one plain run with no button", () => {
    render(<ChatText text="Lunch at noon" lang="en" />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("Lunch at noon")).toBeTruthy();
  });
});
