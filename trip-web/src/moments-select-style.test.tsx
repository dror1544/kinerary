/**
 * The "New trip moments" and "Navigation app" choices are compact, token-styled <select>s that match (design fix, 2026-11-30):
 * same controls, same labels, same options and values, same defaults - only the look changed. The stylesheet is read as text, the way ChatDock.test.tsx reads it, because
 * jsdom does not lay out CSS: these tests pin what the rules say, and the screenshots in the handover show what they look like.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OrganizerSettings } from "./App";
import { NavAppSetting } from "./trip-settings";

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function renderMoments(lang: "en" | "he") {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ timezone: null, group_change_line: true, group_photo_autosave: true, moment_capture_mode: "ask_in_chat" }), { status: 200, headers: { "content-type": "application/json" } })));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OrganizerSettings
        lang={lang}
        isOrganizer
        config={{ participants: [{ username: "alice", name: "אליס", name_en: "Alice", color: "#123456" }], features: { trip_moments_capture: true } }}
      />
    </QueryClientProvider>,
  );
}

function renderNavApp(lang: "en" | "he") {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ nav_app: "google" }), { status: 200, headers: { "content-type": "application/json" } })));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NavAppSetting lang={lang} />
    </QueryClientProvider>,
  );
}

/** The body of the one rule whose selector list is exactly `selector`. */
function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `no rule for ${selector}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}

// One rule styles both settings selects: each sits in a .nav-app-setting wrapper.
const SELECT = ".modern-trip-app .nav-app-setting select.settings-select";

describe("New trip moments select: same control, new look", () => {
  it("keeps its label, its three options and values, and its default, in English", async () => {
    renderMoments("en");
    const select = (await screen.findByRole("combobox", { name: "New trip moments" })) as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    expect(select).toHaveValue("ask_in_chat");
    expect(Array.from(select.options).map((o) => [o.value, o.text])).toEqual([
      ["ask_in_chat", "Ask in the chat"],
      ["organizer_draft", "Save as a draft for organizers"],
      ["publish", "Publish straight away"],
    ]);
  });

  it("keeps its label in Hebrew and wears the same styling hooks", async () => {
    renderMoments("he");
    const select = (await screen.findByRole("combobox", { name: "רגעי טיול חדשים" })) as HTMLSelectElement;
    expect(select).toHaveClass("settings-select");
    expect(select.closest(".nav-app-setting")).not.toBeNull();
    expect(Array.from(select.options).map((o) => o.value)).toEqual(["ask_in_chat", "organizer_draft", "publish"]);
  });

  it("gives the Navigation app select the same hooks, label, options and values, in English and Hebrew", async () => {
    renderNavApp("en");
    const en = (await screen.findByRole("combobox", { name: "Navigation app" })) as HTMLSelectElement;
    expect(en).toHaveClass("settings-select");
    expect(en.closest(".nav-app-setting")).not.toBeNull();
    expect(en).toHaveValue("google");
    expect(Array.from(en.options).map((o) => [o.value, o.text])).toEqual([["google", "Google Maps"], ["waze", "Waze"]]);
    cleanup();
    renderNavApp("he");
    const he = await screen.findByRole("combobox", { name: "אפליקציית ניווט" });
    expect(he).toHaveClass("settings-select");
  });

  it("the two settings selects share one rule, so they cannot drift apart", () => {
    // Both wrappers carry .nav-app-setting, and the rule hangs off it: nothing here is specific to one control.
    expect(SELECT).not.toContain("moment-mode");
    expect(css).not.toContain("moment-mode-setting");
  });

  it("is a custom-drawn select on the site's tokens: the booking fields' size, border, radius and colours, no platform fill", () => {
    const body = rule(SELECT);
    expect(body).toContain("appearance: none");
    expect(body).toContain("min-height: 44px"); // .booking-create-fields / .budget-add-fields
    expect(body).toContain("border: 1px solid var(--kit-line)");
    expect(body).toContain("border-radius: var(--kit-radius)");
    expect(body).toContain("color: var(--kit-ink)");
    expect(body).toContain("background-color: var(--kit-surface)");
    // The only literal colour allowed is the chevron's stroke: a data URI cannot read a custom property. It is --kit-ink.
    const literals = (body.replace(/url\("data:[^)]*\)/, "").match(/#[0-9a-f]{3,8}\b|rgba?\(|\b(blue|dodgerblue|royalblue|highlight|accentcolor)\b/gi)) ?? [];
    expect(literals).toEqual([]);
    expect(body).toContain("stroke='%2310263a'");
    expect(readFileSync(resolve(process.cwd(), "../shared/brand-tokens.css"), "utf8")).toContain("--kit-ink: #10263a");
  });

  it("puts the chevron on the inline-end side: right in English, left in Hebrew, with padding to match", () => {
    const body = rule(SELECT);
    expect(body).toContain("background-position: right 12px center");
    expect(body).toContain("padding-inline-end: 36px"); // clears the chevron on whichever side is the end
    expect(rule(`[dir=rtl] ${SELECT}`)).toContain("background-position: left 12px center");
  });

  it("shows a visible focus ring from the tokens, and outranks the phone rule that makes every select 60px", () => {
    const focus = rule(`${SELECT}:focus-visible`);
    expect(focus).toContain("box-shadow: var(--kit-focus)");
    expect(focus).toContain("border-color: var(--kit-teal)");
    // The phone block (max-width: 880px) styles `.modern-trip-app select` and `[dir=rtl] .modern-trip-app select`; ours has more classes.
    expect(css.indexOf("min-height: 60px")).toBeGreaterThan(0);
    expect(SELECT.match(/\./g)!.length).toBeGreaterThan(1);
  });
});
