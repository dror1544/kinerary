import { deflateSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";

/**
 * AC-5 of the organizer dashboard's new look (docs/specs/sprint-9/x-dashboard-user-pages.md, S1): at 375 px wide nothing
 * overflows horizontally and every control is reachable. The API is answered by `page.route`: this spec needs the web app and a
 * browser, not a control plane (the payload's `ui` flags are proved by control-plane/api/test/dashboard-v2-ui.test.ts).
 */
test.use({ viewport: { width: 375, height: 812 } });

const future = () => new Date(Date.now() + 15 * 60_000).toISOString();
const link = { id: "otl_0123456789abcdef", via: "interview_link", linkedAt: "2026-10-03T10:00:00.000Z", firstSignedInAt: null, lastSignedInAt: "2026-11-20T10:00:00.000Z", name: "Dana With A Rather Long Telegram Name", username: "dana_with_a_long_handle_here" };
const done = { planId: "plan_1", planStatus: "approved", jobState: "succeeded", releaseId: "rel_1", digest: "abc", safeErrorCode: null };
const live = {
  id: "trip_alsace0001", title: "Alsace Christmas markets with the whole extended family and friends", destination: "Colmar, Alsace, France", startDate: "2026-12-02", endDate: "2026-12-06", tripType: "couple",
  lifecycleState: "ready_private", nextAction: "open_trip", interview: { sessionId: "sess_1", state: "confirmed" }, provisioning: done, runtimeReady: true,
  invites: [{ id: "inv_1", displayName: "Tal", runtimeUsername: "tal_the_traveller_with_a_long_name", status: "unused", expiresAt: "2026-12-09T00:00:00.000Z" }],
  members: [
    { id: "memb_1", displayName: "Dana", role: "owner", runtimeUsername: null, you: true, removable: false },
    { id: "memb_2", displayName: "Noa", role: "member", runtimeUsername: "noa", you: false, removable: true },
  ],
  secondaryOrganizers: [{ id: "so_1", name: "Sec", username: "sec", joinedAt: "2026-11-01T00:00:00.000Z" }],
  telegram: { links: [link], groups: { owner: true } },
  whatsapp: { number: "15550100123", owner: true },
  permissions: { role: "owner", dashboard: true, runtime: true, invite: true, requestProvisioning: true },
  ui: { dashboardV2: true }, siteUrl: "https://alsace-with-a-rather-long-family-name.example.test",
};
const planning = { ...live, id: "trip_japan00001", title: "Japan in spring", destination: "Tokyo, Kyoto", lifecycleState: "draft", nextAction: "continue_interview", interview: null, provisioning: null, runtimeReady: false, telegram: { links: [] }, whatsapp: undefined, invites: [], members: [], secondaryOrganizers: [] };
const ended = { ...live, id: "trip_lisbon0001", title: "Lisbon long weekend", destination: "Lisbon", lifecycleState: "completed", nextAction: "view_trip", telegram: { links: [] }, whatsapp: undefined };

/** A solid-colour PNG built in memory (hard rule 3: no image file is committed). */
function solidPng(width: number, height: number, [r, g, b]: [number, number, number]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (bytes: Buffer) => { let c = 0xffffffff; for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// "external": no uploaded hero (the cover is 404), but the trip site's own photo is named by `cover-source`, an https address the
// BROWSER loads (S2b); "external-broken" names one that does not load.
type Cover = "none" | "photo" | "white" | "external" | "external-broken";
const EXTERNAL_PHOTO = "https://images.example.test/alsace.jpg?w=2400&q=80";
const externalRequests: Array<{ url: string; referer: string | undefined }> = [];
// x-dashboard-people-and-status P1: the companion's status as the control plane answers it (its sentences are literals there). Healthy by
// default; `trip` is the wrong one, with its what-to-do sentence, so the 375 px layout is tested with the longest status text there is.
type CompanionStatusMock = { state: string; line: string; asOf: string | null; rows: Array<{ key: string; title: string; mark: string; line: string; todo: string | null }> };
const STATUS_ONLINE: CompanionStatusMock = {
  state: "online", line: "Online · answered 12 min ago", asOf: "2026-12-04T10:51:00.000Z",
  rows: [
    { key: "awake", title: "Awake", mark: "ok", line: "Awake and ready", todo: null },
    { key: "chats", title: "In your chats", mark: "ok", line: "Telegram linked · WhatsApp: unknown", todo: null },
    { key: "trip", title: "Connected to the trip", mark: "ok", line: "Can read the trip", todo: null },
  ],
};
const STATUS_TRIP: CompanionStatusMock = {
  state: "trip", line: "Can't read the trip site", asOf: "2026-12-04T10:51:00.000Z",
  rows: [
    { key: "awake", title: "Awake", mark: "ok", line: "Awake and ready", todo: null },
    { key: "chats", title: "In your chats", mark: "unknown", line: "WhatsApp set up · connection unknown", todo: null },
    { key: "trip", title: "Connected to the trip", mark: "warn", line: "Can't read the trip site", todo: "This usually clears up on its own. If it is still like this in an hour, let us know." },
  ],
};
// x-dashboard-people-and-status P3: who is on the trip, as the control plane answers it. "site" is the trip's own list (with a long name, to
// test the 375 px layout at its worst); "old-site" is a trip site that cannot list its travellers yet, which gives the account-based list.
type PeopleMock = "site" | "old-site";
const longName = "Alexandra-Marguerite van der Westhuizen-Papadopoulos the Third";
const seen = (at: string | null, state: "seen" | "invited" | "none" = at ? "seen" : "none") => ({ state, at });
const PEOPLE_SITE = {
  source: "site", count: 3, onSite: 1, inChats: 2, asOf: "2026-12-05T10:00:00.000Z",
  people: [
    { username: "dana", name: longName, role: "organizer", family: "a", site: seen("2026-12-04T10:00:00.000Z"), telegram: "in_group", whatsapp: "unknown" },
    { username: "lee", name: "Lee", role: "member", family: "a", site: seen(null, "invited"), telegram: "unknown", whatsapp: "connected" },
    { username: "avi", name: "Avi", role: "member", family: null, site: seen(null), telegram: "not_linked", whatsapp: "unknown" },
  ],
  accounts: [{ name: "Gil with a rather long account name", role: "member", site: seen(null) }], organizers: [{ name: "Sami" }],
};
const PEOPLE_ACCOUNTS = {
  source: "accounts", count: 2, onSite: 1, inChats: null, asOf: "2026-12-05T10:00:00.000Z", people: [],
  accounts: [{ name: "Dana", role: "owner", site: seen("2026-12-04T10:00:00.000Z") }, { name: "Noa", role: "member", site: seen(null) }], organizers: [],
};
async function mockApi(page: Page, scope: "full" | "telegram" = "full", cover: Cover = "photo", status: CompanionStatusMock = STATUS_ONLINE, people: PeopleMock = "site") {
  externalRequests.length = 0;
  // S5a: the companion, with a long name so the 375 px panel is tested at its worst; a PUT moves it the way the server would.
  const companion: { name: string; names: string[]; level: 1 | 2 | 3; effectiveLevel: 1 | 2 | 3; groups: number; platforms: { telegram: number; whatsapp: number }; renamePolicy: "organizers" | "everyone"; status: CompanionStatusMock } = {
    name: "Lumi the very friendly travel companion", names: ["Lumi the very friendly travel companion", "לומי"], level: 3, effectiveLevel: 3, groups: 3, platforms: { telegram: 1, whatsapp: 2 }, renamePolicy: "organizers", status,
  };
  await page.route("https://images.example.test/**", async (route) => {
    externalRequests.push({ url: route.request().url(), referer: route.request().headers().referer });
    if (cover === "external-broken") return route.fulfill({ status: 404, contentType: "text/plain", body: "gone" });
    return route.fulfill({ status: 200, contentType: "image/png", body: solidPng(64, 32, [60, 120, 200]) });
  });
  await page.route("**/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    const ok = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === `/v1/trips/${live.id}/cover-source`) return cover.startsWith("external") ? ok({ url: EXTERNAL_PHOTO }) : ok({ error: "NOT_FOUND" }, 404);
    if (path === `/v1/trips/${live.id}/cover`) {
      if (cover === "none" || cover.startsWith("external")) return ok({ error: "NOT_FOUND" }, 404);
      const body = cover === "white" ? solidPng(64, 32, [255, 255, 255]) : solidPng(64, 32, [200, 120, 60]);
      return route.fulfill({ status: 200, contentType: "image/png", headers: { "x-cover-focal-x": "0.3", "x-cover-focal-y": "0.6" }, body });
    }
    if (path === "/v1/me") return ok({ id: "user_1", displayName: "Dana", scope, ui: { dashboardV2: true } });
    if (path === "/v1/trips") return ok({ trips: [live, planning, ended] });
    if (path === `/v1/trips/${live.id}`) return ok(live);
    if (path === `/v1/trips/${live.id}/people`) return ok(people === "site" ? PEOPLE_SITE : PEOPLE_ACCOUNTS);
    // x-telegram-identity-link: one person who linked themselves, with a long Telegram first name and handle (the 375 px layout at its worst).
    if (path === `/v1/trips/${live.id}/telegram-identity-links` && method === "GET") return ok({ links: [{ id: "tpl_selflink1", username: "lee", name: "Lee", telegramFirstName: "Leopoldine-Maximiliane", telegramUsername: "leopoldine_maximiliane_the_traveller", linkedAt: "2026-12-06T10:00:00.000Z" }] });
    if (path === `/v1/trips/${live.id}/companion`) {
      if (method === "PUT") { const change = JSON.parse(route.request().postData() ?? "{}"); if (change.level) companion.level = companion.effectiveLevel = change.level; if (change.name) { companion.names = change.name.split(" / "); companion.name = companion.names[0]; } if (change.renamePolicy) companion.renamePolicy = change.renamePolicy; }
      return ok(companion);
    }
    if (path.endsWith("/telegram-groups") && method === "GET") return ok({ groups: [{ bindingId: "tcb_g1", name: "A Telegram group with a very long name that goes on and on", connectedAt: "2026-11-01T10:00:00.000Z" }] });
    if (path.endsWith("/whatsapp-connections") && method === "GET") return ok({ connections: [{ bindingId: "tcb_w1", kind: "group", name: "Family and friends of the extended family", via: "group_code", connectedAt: "2026-11-02T10:00:00.000Z", lastFour: "4567" }] });
    if (path.endsWith("/photo-library") && method === "GET") return ok({ syncEnabled: true, switchEnabled: true, library: { id: "pc_1", service: "immich", serverHost: "photos.example.net" } });
    if (path === "/v1/photo-connections") return ok({ connections: [{ id: "pc_1", service: "immich", serverUrl: "https://photos.example.net", publicUrl: null, state: "active", isDefault: true, lastCheckedAt: "2026-11-20T10:00:00.000Z", lastErrorCode: null }] });
    if (path.endsWith("/telegram-link")) return ok({ deepLink: "https://t.me/example_bot?start=abc", expiresAt: future() }, 201);
    if (path.endsWith("/telegram-group-link")) return ok({ link: "https://t.me/example_bot?startgroup=abc&admin=pin_messages", expiresAt: future() }, 201);
    if (path.endsWith("/whatsapp-codes")) return ok({ link: "https://wa.me/15550100123?text=KWA-ABCDEFGH", expiresAt: future() }, 201);
    if (path.endsWith("/secondary-organizer-link")) return ok({ deepLink: "https://t.me/example_bot?start=org", expiresAt: future() }, 201);
    return ok({ error: "NOT_FOUND" }, 404);
  });
}

/** No horizontal scroll, and nothing that can be pressed starts left of the screen or ends right of it. */
async function expectFits(page: Page, label: string) {
  const problems = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const found: string[] = [];
    if (document.documentElement.scrollWidth > width) found.push(`page scrolls sideways: ${document.documentElement.scrollWidth} > ${width}`);
    for (const el of document.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, [role=switch]")) {
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none") continue;
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (box.left < -0.5 || box.right > width + 0.5) found.push(`${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40)}" spans ${Math.round(box.left)}..${Math.round(box.right)}`);
    }
    return found;
  });
  expect(problems, label).toEqual([]);
}

test("My trips at 375 px: nothing overflows, the rows, chat menus and the services card are all reachable", async ({ page }) => {
  await mockApi(page);
  await page.goto("/trips");
  await expect(page.getByRole("heading", { level: 1, name: "My trips" })).toBeVisible();
  await expect(page.getByRole("complementary", { name: "Your services" })).toBeVisible();
  await expect(page.locator(".v2-row")).toHaveCount(3);
  await expectFits(page, "My trips");
  // a chat menu hangs from its row without leaving the screen
  await page.getByRole("button", { name: `Telegram options for ${live.title}` }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expectFits(page, "My trips with a chat menu open");
  const menu = await page.getByRole("menu").boundingBox();
  expect(menu!.x).toBeGreaterThanOrEqual(0);
  expect(menu!.x + menu!.width).toBeLessThanOrEqual(375.5);
  await page.keyboard.press("Escape");
  // the photo library panel
  await page.getByRole("button", { name: /^Immich/ }).click();
  const dialog = page.getByRole("dialog", { name: "Photo library" });
  await expect(dialog).toBeVisible();
  await expectFits(page, "My trips, photo library panel");
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: /^Immich/ })).toBeFocused();
});

test("the trip page at 375 px: nothing overflows, every tile opens a panel whose controls are all on screen, Escape closes it", async ({ page }) => {
  await mockApi(page);
  await page.goto(`/trips/${live.id}/setup`);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Alsace Christmas markets");
  await expect(page.getByText("Setup complete")).toBeVisible();
  await expectFits(page, "trip page");
  for (const [tile, title, ready] of [
    [/^Telegram/, "Telegram", /Unlink Telegram · linked/], [/^WhatsApp/, "WhatsApp", /Unlink WhatsApp · linked/],
    [/^People/, "People", /Confirm remove|Remove$/], [/^Immich/, "Photos", null],
  ] as const) {
    const opener = page.getByRole("button", { name: tile });
    await opener.click();
    const dialog = page.getByRole("dialog", { name: title });
    await expect(dialog).toBeVisible();
    await expect(dialog).toBeFocused();
    if (ready) await expect(dialog.getByRole("button", { name: ready }).first()).toBeVisible();
    else await expect(dialog.getByRole("switch")).toBeVisible();
    await expectFits(page, `${title} panel`);
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), `${title} panel scrolls sideways`).toBe(true);
    // every control in the panel can be scrolled to and pressed: the Close button is the first stop of the panel's own Tab cycle
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  }
  // the (i) and an unlink confirmation also fit
  await page.getByRole("button", { name: /^Telegram/ }).click();
  const panel = page.getByRole("dialog", { name: "Telegram" });
  await panel.getByRole("button", { name: "How this works" }).click();
  await panel.getByRole("button", { name: /Unlink Telegram · linked/ }).click();
  await expect(panel.getByRole("group", { name: "Confirm unlink" })).toBeVisible();
  await expectFits(page, "Telegram panel with the explanation and a confirmation open");
});

test("the Companion panel at 375 px: the tile, the name field, the three levels (each at least 44 px) and the placeholder all fit, and a change moves the control", async ({ page }) => {
  await mockApi(page);
  await page.goto(`/trips/${live.id}/setup`);
  const tile = page.getByRole("button", { name: /^Companion/ });
  // P1: the tile says whether the companion is working, and its pill carries a WORD (the state is not the tint alone)
  await expect(tile).toContainText("Online · answered 12 min ago");
  await expect(tile.locator(".state-pill")).toHaveText("Online");
  await expectFits(page, "trip page with the Companion tile");
  await tile.click();
  const dialog = page.getByRole("dialog", { name: "Companion" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toBeFocused();
  // P1: the three rows, each with its mark as a word and a line; nothing wrong, so no what-to-do sentence
  const statusRows = dialog.locator(".v2-companion-status-row");
  await expect(statusRows).toHaveCount(3);
  await expect(statusRows.nth(0)).toContainText("Awake: OK");
  await expect(statusRows.nth(1)).toContainText("Telegram linked · WhatsApp: unknown");
  await expect(statusRows.nth(2)).toContainText("Connected to the trip: OK");
  await expect(dialog.locator(".v2-companion-status-todo")).toHaveCount(0);
  await expect(dialog.getByText(/^As of /)).toBeVisible();
  await expectFits(page, "Companion panel with the status rows");
  await expect(dialog.getByText("Coming later")).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Name" })).toHaveValue("Lumi the very friendly travel companion / לומי");
  // S5a2: the count by app and the Telegram-only /proactive line wrap inside the panel
  await expect(dialog.getByText("Applies to every group of this trip: 1 Telegram, 2 WhatsApp.")).toBeVisible();
  await expect(dialog.getByText("A Telegram group's own /proactive command still changes that group alone.")).toBeVisible();
  await expectFits(page, "Companion panel");
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), "Companion panel scrolls sideways").toBe(true);
  for (const label of ["Waits to be called", "Follows the chat", "Joins in"]) {
    const box = await dialog.getByRole("button", { name: label }).boundingBox();
    expect(box!.height, `${label} is at least 44 px tall`).toBeGreaterThanOrEqual(43.5);
  }
  await dialog.getByRole("button", { name: "Waits to be called" }).click();
  await expect(dialog.getByRole("button", { name: "Waits to be called" })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByText(/uses it from the next message/)).toBeVisible();
  await expectFits(page, "Companion panel after a change");
  // Who may rename it (2026-12-01): a real checkbox, the whole labelled row at least 44 px tall, checked by default; unchecking by
  // the keyboard shows the one-line consequence, and nothing overflows with the long name.
  const renameBox = dialog.getByRole("checkbox", { name: /^Only organizers can rename Lumi the very friendly/ });
  await expect(renameBox).toBeChecked();
  const row = await renameBox.locator("xpath=ancestor::label").boundingBox();
  expect(row!.height, "the rename row is at least 44 px tall").toBeGreaterThanOrEqual(43.5);
  // the box itself stays a box: the text-field rule (full width, bordered) must not reach it
  const tick = await renameBox.boundingBox();
  expect(tick!.width, "the checkbox is not stretched like a text field").toBeLessThanOrEqual(30);
  expect(tick!.height, "the checkbox is not stretched like a text field").toBeLessThanOrEqual(30);
  await renameBox.focus();
  await page.keyboard.press("Space");
  await expect(renameBox).not.toBeChecked();
  const consequence = dialog.getByText(/^Anyone in the chats can then rename Lumi the very friendly travel companion, including people who aren't on the trip\.$/);
  await expect(consequence).toBeVisible();
  await expectFits(page, "Companion panel with the rename consequence line");
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), "Companion panel scrolls sideways with the consequence line").toBe(true);
  await page.keyboard.press("Space");
  await expect(renameBox).toBeChecked();
  await expect(consequence).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(tile).toBeFocused();
  await expect(tile).toContainText("Online · answered 12 min ago");
});

test("the Companion status when something is wrong at 375 px: the tile and the panel say so in words, with what to do, and nothing overflows", async ({ page }) => {
  await mockApi(page, "full", "photo", STATUS_TRIP);
  await page.goto(`/trips/${live.id}/setup`);
  const tile = page.getByRole("button", { name: /^Companion/ });
  await expect(tile).toContainText("Can't read the trip site");
  await expect(tile.locator(".state-pill")).toHaveText("Can't read trip");
  await expectFits(page, "trip page with a Companion tile that needs attention");
  await tile.click();
  const dialog = page.getByRole("dialog", { name: "Companion" });
  const wrong = dialog.locator(".v2-companion-status-row").nth(2);
  await expect(wrong).toContainText("Connected to the trip: Needs attention");
  await expect(wrong).toContainText("If it is still like this in an hour, let us know.");
  await expect(dialog.locator(".v2-companion-status-row").nth(1)).toContainText("In your chats: Unknown");
  await expectFits(page, "Companion panel with a status that needs attention");
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), "Companion panel scrolls sideways with a wrong status").toBe(true);
});

test("the People tile and panel at 375 px: the count line, a long name, every state in words, and nothing overflows", async ({ page }) => {
  await mockApi(page);
  await page.goto(`/trips/${live.id}/setup`);
  const tile = page.getByRole("button", { name: /^People/ });
  await expect(tile).toContainText("3 people · 1 on the site · 2 in the chats");
  await expectFits(page, "trip page with the People tile");
  await tile.click();
  const dialog = page.getByRole("dialog", { name: "People" });
  const rows = dialog.getByRole("list", { name: "Travellers" }).locator(".v2-people-row");
  await expect(rows.first()).toContainText(longName);
  await expect(rows.first()).toContainText("Telegram: In the group");
  await expect(rows.nth(1)).toContainText("Invited, not opened yet");
  await expect(rows.nth(1)).toContainText("Telegram: Couldn't check");
  await expect(rows.nth(1)).toContainText("WhatsApp: Connected privately");
  await expect(rows.nth(2)).toContainText("Hasn't logged in yet");
  await expect(dialog).toContainText("Also organizing, not counted: Sami");
  await expectFits(page, "People panel");
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), "People panel scrolls sideways").toBe(true);
  // x-telegram-identity-link: "Linked by themselves · Release" on the one person who did, and its question, at 375 px.
  await expect(rows.nth(1)).toContainText("Linked by themselves (Leopoldine-Maximiliane @leopoldine_maximiliane_the_traveller)");
  await expect(rows.nth(0)).not.toContainText("Linked by themselves");
  await rows.nth(1).getByRole("button", { name: "Release" }).click();
  await expect(rows.nth(1)).toContainText("will not be asked again on this trip");
  await expectFits(page, "People panel with the Release question");
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), "People panel scrolls sideways with the Release question").toBe(true);
});

test("the People tile at 375 px on a trip site that cannot list its travellers yet: 'people with a login', never the headcount, no error text", async ({ page }) => {
  await mockApi(page, "full", "photo", STATUS_ONLINE, "old-site");
  await page.goto(`/trips/${live.id}/setup`);
  const tile = page.getByRole("button", { name: /^People/ });
  await expect(tile).toContainText("2 people with a login");
  await expect(tile).not.toContainText("in the chats");
  await expectFits(page, "trip page with the account-based People tile");
  await tile.click();
  const dialog = page.getByRole("dialog", { name: "People" });
  await expect(dialog).toContainText("not the headcount");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expectFits(page, "account-based People panel");
});

test("a Telegram-scoped session at 375 px: one banner, Locked tiles, and still nothing overflows", async ({ page }) => {
  await mockApi(page, "telegram");
  await page.goto(`/trips/${live.id}/setup`);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Alsace Christmas markets");
  await expect(page.getByText("Locked").first()).toBeVisible();
  await expect(page.locator(".scope-banner")).toHaveCount(1);
  await expectFits(page, "scoped trip page");
});

// ── S2: the cover photo and the address (AC-6, AC-7) ─────────────────────────────────────────────────────────────────

test("the trip header at 375 px with a cover photo: the image fills it at the site's focal point, the address, Copy and Change photo all fit and Copy copies the public address", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await mockApi(page, "full", "photo");
  await page.goto(`/trips/${live.id}/setup`);
  const header = page.locator("header.v2-trip-header");
  await expect(header).toHaveClass(/has-cover/);
  const image = header.locator("img.v2-trip-cover");
  await expect(image).toBeVisible();
  expect(await image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), "the picture decoded").toBe(true);
  expect(await image.evaluate((el) => getComputedStyle(el).objectPosition)).toBe("30% 60%");
  const [head, picture] = [await header.boundingBox(), await image.boundingBox()];
  expect(Math.abs(picture!.width - head!.width)).toBeLessThanOrEqual(2);
  expect(Math.abs(picture!.height - head!.height)).toBeLessThanOrEqual(2);
  await expect(header.getByText(live.siteUrl)).toBeVisible();
  await expect(header.getByRole("link", { name: "Change photo" })).toBeVisible();
  await expect(header.getByRole("link", { name: /Open trip/ })).toBeVisible();
  await expectFits(page, "trip page with a cover photo");
  await header.getByRole("button", { name: "Copy the trip site address" }).click();
  await expect(header.getByText("Copied", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(live.siteUrl);
  await expectFits(page, "trip page after Copy");
});

// ── S2b: no uploaded hero, so the photo the trip site itself shows (AC-6b) ───────────────────────────────────────────

test("the trip header at 375 px with no uploaded hero shows the trip site's own photo, loaded by the browser with no referrer, at the default focal point", async ({ page }) => {
  await mockApi(page, "full", "external");
  await page.goto(`/trips/${live.id}/setup`);
  const header = page.locator("header.v2-trip-header");
  await expect(header).toHaveClass(/has-cover/);
  const image = header.locator("img.v2-trip-cover");
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute("src", EXTERNAL_PHOTO);
  await expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
  expect(await image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), "the picture loaded").toBe(true);
  expect(await image.evaluate((el) => getComputedStyle(el).objectPosition)).toBe("50% 45%");
  expect(externalRequests.length, "the browser asked the photo's own host").toBeGreaterThan(0);
  expect(externalRequests.every((request) => request.referer === undefined), "and sent no referrer").toBe(true);
  await expect(header.getByText(live.siteUrl)).toBeVisible();
  await expectFits(page, "trip page with the site's own photo");
});

test("an external photo that does not load leaves the plain band, with no broken image", async ({ page }) => {
  await mockApi(page, "full", "external-broken");
  await page.goto(`/trips/${live.id}/setup`);
  const header = page.locator("header.v2-trip-header");
  await expect(header.getByRole("heading", { level: 1 })).toContainText("Alsace Christmas markets");
  await expect(header.locator("img")).toHaveCount(0);
  await expect(header).not.toHaveClass(/has-cover/);
  await expectFits(page, "trip page, the site's photo did not load");
});

test("the trip header at 375 px without a hero is the plain band: no image anywhere, the address and Copy still fit", async ({ page }) => {
  await mockApi(page, "full", "none");
  await page.goto(`/trips/${live.id}/setup`);
  const header = page.locator("header.v2-trip-header");
  await expect(header.getByRole("heading", { level: 1 })).toContainText("Alsace Christmas markets");
  await expect(header.getByRole("button", { name: "Copy the trip site address" })).toBeVisible();
  await page.waitForTimeout(150);
  await expect(header.locator("img")).toHaveCount(0);
  await expect(header).not.toHaveClass(/has-cover/);
  await expectFits(page, "trip page without a hero");
});

test("white text over the WORST photo (a pure white one) keeps at least 4.5:1: the scrim alone, measured in the browser", async ({ page }) => {
  await mockApi(page, "full", "white");
  await page.goto(`/trips/${live.id}/setup`);
  const header = page.locator("header.v2-trip-header");
  await expect(header).toHaveClass(/has-cover/);
  await expect.poll(() => header.locator("img.v2-trip-cover").evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
  // Everything drawn ON the header is hidden, so the screenshot is the background only: the picture under its scrim.
  await page.addStyleTag({ content: ".v2-trip-header-main, .v2-trip-actions { visibility: hidden !important; }" });
  const box = (await header.boundingBox())!;
  const shot = await page.screenshot({ clip: { x: box.x + 16, y: box.y + 16, width: box.width - 32, height: box.height - 32 } });
  const brightest = await page.evaluate(async (base64) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
    const canvas = document.createElement("canvas"); canvas.width = bitmap.width; canvas.height = bitmap.height;
    const context = canvas.getContext("2d")!; context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    const channel = (value: number) => { const s = value / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    let max = 0;
    for (let i = 0; i < data.length; i += 4) max = Math.max(max, 0.2126 * channel(data[i]!) + 0.7152 * channel(data[i + 1]!) + 0.0722 * channel(data[i + 2]!));
    return max;
  }, shot.toString("base64"));
  const contrast = 1.05 / (brightest + 0.05);
  console.log(`white text on the brightest background pixel of a white photo: ${contrast.toFixed(2)}:1`);
  expect(contrast).toBeGreaterThanOrEqual(4.5);
});
