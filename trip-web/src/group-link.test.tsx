/**
 * "Also on Telegram" in the menu (docs/specs/sprint-9/x-web-group-chat.md, D5 and AC-36; Dror, 2026-11-30: members keep the link).
 *
 * With `web_chat` on, every signed-in member, not only an organizer, finds the trip's Telegram group in the app menu when
 * `GET /api/companion/group-link` has a link. Nothing is drawn with the switch off, with no link, or with a link that is not
 * `https://t.me/...`. The whole App against a fetch stand-in that records every call.
 */
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { safeTelegramGroupUrl } from "./external-url";
import { config, dayItems, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

function serve(opts: { web_chat?: boolean; organizer?: boolean; groupUrl?: string | null } = {}) {
  const { web_chat = true, organizer = false, groupUrl = "https://t.me/+trip" } = opts;
  const calls: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const all = stubTripFetch(() => ({
    config: config(web_chat ? { web_chat: true } : undefined), today: todayContext(dayItems()), items: dayItems(),
    user: { username: "avi", name: "אבי", name_en: "Avi", is_organizer: organizer },
  }));
  const base = all.getMockImplementation()!;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://trip.test");
    if (url.pathname === "/api/events") return new Response(null, { status: 404 });
    if (url.pathname.startsWith("/api/chat/")) {
      if (url.pathname === "/api/chat/messages") return json({ messages: [], has_more: false, cursor: 0, unread: 0 });
      if (url.pathname === "/api/chat/changes") return json({ changes: [], has_more: false, cursor: 0, unread: 0 });
      if (url.pathname === "/api/chat/read") return json({ ok: true, unread: 0 });
      if (url.pathname === "/api/chat/organizer") return json({ items: [], companion: { status: "connected", last_pull_at: null } });
      return json({ error: "not stubbed" }, 404);
    }
    if (url.pathname.startsWith("/api/companion/")) {
      calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
      if (url.pathname === "/api/companion/group-link") return json({ group_url: groupUrl });
      return json({ error: "not stubbed" }, 404);
    }
    return base(input);
  }));
  return { calls, asked: () => calls.filter((call) => call.endsWith("/api/companion/group-link")) };
}

beforeEach(() => { useJsdomBasics(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

const openMenu = async () => { fireEvent.click(await screen.findByRole("button", { name: "More" })); return screen.getByRole("dialog", { name: "Trip menu" }); };
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });

describe("the menu entry", () => {
  for (const organizer of [false, true]) {
    it(`${organizer ? "an organizer" : "a member"} sees "Also on Telegram" with the link, opening in a new tab without an opener`, async () => {
      serve({ organizer });
      renderTrip();
      await settle();
      await openMenu();
      const link = await screen.findByRole("link", { name: /Also on Telegram/ });
      expect(link.getAttribute("href")).toBe("https://t.me/+trip");
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    });
  }

  it("the Hebrew menu says \"גם בטלגרם\"", async () => {
    localStorage.setItem("tripLang", "he");
    serve();
    renderTrip();
    await settle();
    fireEvent.click(await screen.findByRole("button", { name: "עוד" }));
    const link = await screen.findByRole("link", { name: /גם בטלגרם/ });
    expect(link.getAttribute("href")).toBe("https://t.me/+trip");
  });

  it("with the switch off nothing is drawn and the route is never asked", async () => {
    const server = serve({ web_chat: false });
    renderTrip();
    await settle();
    await openMenu();
    expect(screen.queryByRole("link", { name: /Also on Telegram/ })).toBeNull();
    expect(server.asked()).toEqual([]);
  });

  it("with no group link nothing is drawn", async () => {
    const server = serve({ groupUrl: null });
    renderTrip();
    await settle();
    await openMenu();
    expect(server.asked().length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: /Also on Telegram/ })).toBeNull();
  });

  for (const hostile of ["javascript:alert(1)", "https://evil.example/+trip", "http://t.me/+trip", "https://t.me.evil.example/+trip", "https://t.me@evil.example/+trip", "data:text/html,x"]) {
    it(`a hostile value ${hostile} is never shown`, async () => {
      const server = serve({ groupUrl: hostile });
      renderTrip();
      await settle();
      await openMenu();
      expect(server.asked().length).toBeGreaterThan(0);
      expect(screen.queryByRole("link", { name: /Also on Telegram/ })).toBeNull();
      expect(document.querySelector("a[href*='evil'], a[href^='javascript'], a[href^='data']")).toBeNull();
    });
  }

  it("asks once and does not poll", async () => {
    const server = serve();
    renderTrip();
    await settle();
    await openMenu();
    await settle();
    expect(server.asked().length).toBe(1);
  });
});

describe("safeTelegramGroupUrl", () => {
  it("accepts only https://t.me invite and name links, rebuilt from the path", () => {
    expect(safeTelegramGroupUrl("https://t.me/+AbC_-12")).toBe("https://t.me/+AbC_-12");
    expect(safeTelegramGroupUrl("https://t.me/trip_family")).toBe("https://t.me/trip_family");
    for (const bad of [null, undefined, "", "http://t.me/+x", "https://telegram.me/+x", "https://t.me.evil.example/+x", "https://user:pw@t.me/+x", "https://t.me:444/+x",
      "https://t.me/+x?a=b", "https://t.me/+x#f", "https://t.me/", "https://t.me/a/b", "javascript:alert(1)", "not a url"]) {
      expect(safeTelegramGroupUrl(bad as string | null | undefined), String(bad)).toBe("");
    }
  });
});
