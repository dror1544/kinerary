/**
 * The old async Companion pages speak like the chat (Dror, 2026-12-10: "make same as others"; docs/specs/sprint-9/x-web-group-chat.md, D12).
 *
 * Every sentence about the bot in CompanionPanel, CompanionOrganizerTools and CompanionTasks is derived in render from the `bot` the app
 * builds for the chat: its name where the sentence can carry one, "הבוט" / "the companion" when there is none, and Hebrew verbs in the
 * bot's gender. Hebrew is flagged for a native review; these tests pin the wording as drafted.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanionOrganizerTools } from "./CompanionOrganizerTools";
import { CompanionPanel } from "./CompanionPanel";
import { CompanionTasks } from "./CompanionTasks";
import { api } from "./api";
import { botWho, type BotWho } from "./chat-bot-copy";
import { config as tripConfig, dayItems, renderTrip, stubTripFetch, todayContext, useJsdomBasics } from "./test/video-fixtures";

vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), api: vi.fn() }));

afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); window.location.hash = ""; });

const NONE = botWho("");
const DANA = botWho("דנה", "female"); // a Hebrew name, feminine
const AVI = botWho("אבי", "male"); // a Hebrew name, masculine
const NEUTRAL = botWho("גל", "neutral"); // Hebrew has no neuter: masculine
const VICTOR = botWho("Victor", "male"); // a Latin name in a Hebrew sentence

const question = { id: "q", author: "bob", text: "Later?", kind: "question", created_at: "2026-09-12T09:00:00Z" };
const board = (extra: Record<string, unknown> = {}) => ({ connection: null, latest_update: null, inbox_active: true, messages: [] as unknown[], ...extra });
function serve(opts: { conversation?: Record<string, unknown>; command?: () => string | null } = {}) {
  vi.mocked(api).mockImplementation(((path: string) => Promise.resolve(
    path.endsWith("/connection") ? { binding_command: opts.command ? opts.command() : null, organizer_bot_username: "Kinerary_bot" }
      : path.endsWith("/tasks") ? { available: true, scheduler_running: true, tasks: [] }
        : board(opts.conversation),
  )) as never);
}
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const wrap = (qc: QueryClient, node: React.ReactElement) => <QueryClientProvider client={qc}>{node}</QueryClientProvider>;
const panel = (bot: BotWho, lang: "he" | "en", organizer = false) => <CompanionPanel name={bot.name || "Trip companion"} bot={bot} lang={lang} isOrganizer={organizer} />;
const tools = (bot: BotWho, lang: "he" | "en") => <CompanionOrganizerTools bot={bot} lang={lang} headingId="h" />;

describe("CompanionPanel", () => {
  it("English, no name: every sentence reads as it always did", async () => {
    serve({ conversation: { inbox_active: false, messages: [question] }, command: () => null });
    render(wrap(client(), panel(NONE, "en", true)));
    expect(await screen.findByText("The companion is not checking website messages right now. You can leave a question for when it returns.")).toBeInTheDocument();
    expect(screen.getByText("Waiting for the companion")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send to companion" })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Private companion chat" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Companion settings" })).toBeInTheDocument();
    expect(screen.getByText(/open the private companion chat and send/)).toBeInTheDocument();
    expect(screen.getByText(/The bot returns the trip-specific command to paste into your group\./)).toBeInTheDocument();
  });

  it("English, named: the name carries every sentence about the bot", async () => {
    serve({ conversation: { inbox_active: false, messages: [question] }, command: () => null });
    render(wrap(client(), panel(VICTOR, "en", true)));
    expect(await screen.findByText("Victor is not checking website messages right now. You can leave a question for when Victor returns.")).toBeInTheDocument();
    expect(screen.getByText("Waiting for Victor")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send to Victor" })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Private chat with Victor" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Victor settings" })).toBeInTheDocument();
    expect(screen.getByText(/open the private chat with Victor and send/)).toBeInTheDocument();
    expect(screen.getByText(/Victor returns the trip-specific command to paste into your group\./)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/companion|The bot/i);
  });

  it("Hebrew, no name: 'הבוט' everywhere, never 'העוזר', verbs masculine", async () => {
    serve({ conversation: { inbox_active: false, messages: [question] }, command: () => null });
    render(wrap(client(), panel(NONE, "he", true)));
    expect(await screen.findByText("הבוט אינו בודק כרגע הודעות באתר. אפשר להשאיר שאלה לזמן שבו הבוט יחזור.")).toBeInTheDocument();
    expect(screen.getByText("ממתין לבוט")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "שליחה לבוט" })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "שיחה פרטית עם הבוט" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "הגדרות הבוט" })).toBeInTheDocument();
    expect(screen.getByText(/יש לפתוח את השיחה הפרטית עם הבוט ולשלוח/)).toBeInTheDocument();
    expect(screen.getByText(/הבוט יחזיר את הפקודה של הטיול להדבקה בקבוצה\./)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("עוזר");
  });

  it("Hebrew, a feminine name: the inbox sentence and the group-command sentence are feminine", async () => {
    serve({ conversation: { inbox_active: false, messages: [question] }, command: () => null });
    render(wrap(client(), panel(DANA, "he", true)));
    expect(await screen.findByText("דנה אינה בודקת כרגע הודעות באתר. אפשר להשאיר שאלה לזמן שבו דנה תחזור.")).toBeInTheDocument();
    expect(screen.getByText("ממתין לדנה")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "שליחה לדנה" })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "שיחה פרטית עם דנה" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "הגדרות דנה" })).toBeInTheDocument();
    expect(screen.getByText(/יש לפתוח את השיחה הפרטית עם דנה ולשלוח/)).toBeInTheDocument();
    expect(screen.getByText(/דנה תחזיר את הפקודה של הטיול להדבקה בקבוצה\./)).toBeInTheDocument();
  });

  it("Hebrew, masculine / neutral / Latin names: masculine verbs", async () => {
    serve({ conversation: { inbox_active: false }, command: () => null });
    for (const bot of [AVI, NEUTRAL, VICTOR]) {
      render(wrap(client(), panel(bot, "he", true)));
      expect(await screen.findByText(`${bot.name} אינו בודק כרגע הודעות באתר. אפשר להשאיר שאלה לזמן שבו ${bot.name} יחזור.`)).toBeInTheDocument();
      expect(await screen.findByText(new RegExp(`${bot.name} יחזיר את הפקודה של הטיול להדבקה בקבוצה\\.`))).toBeInTheDocument();
      cleanup();
    }
    render(wrap(client(), panel(VICTOR, "he", true)));
    expect(await screen.findByRole("button", { name: "שליחה ל-Victor" })).toBeInTheDocument();
  });

  it("a saved message: the notice follows the bot on the next render, even when the bot changes after the save", async () => {
    serve();
    const qc = client();
    const view = render(wrap(qc, panel(NONE, "he")));
    await screen.findByText("עדיין לא שותף כאן עדכון מהקבוצה.");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "אפשר להתחיל מאוחר?" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "שליחה לבוט" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "שליחה לבוט" }));
    expect(await screen.findByText("נשמר. ממתין לתשובת הבוט.")).toBeInTheDocument();
    view.rerender(wrap(qc, panel(DANA, "he")));
    expect(screen.getByText("נשמר. ממתין לתשובת דנה.")).toBeInTheDocument();
    view.rerender(wrap(qc, panel(VICTOR, "en")));
    expect(screen.getByText("Saved. Waiting for Victor to reply.")).toBeInTheDocument();
    view.rerender(wrap(qc, panel(NONE, "en")));
    expect(screen.getByText("Saved. Waiting for the companion to reply.")).toBeInTheDocument();
  });

  it("the 'no active command' notice names the bot, and follows a later change of bot or language", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn() } });
    let live = true; // the command is active while the page loads and expired by the time of the click
    serve({ command: () => (live ? "/group KIN-ABC" : null) });
    const qc = client();
    const view = render(wrap(qc, tools(DANA, "he")));
    const button = await screen.findByRole("button", { name: "העתקת פקודה" });
    await waitFor(() => expect(button).toBeEnabled());
    live = false;
    fireEvent.click(button);
    expect(await screen.findByText("אין פקודת חיבור פעילה. אפשר לבקש מדנה בפרטי פקודה חדשה.")).toBeInTheDocument();
    view.rerender(wrap(qc, tools(NONE, "he")));
    expect(screen.getByText("אין פקודת חיבור פעילה. אפשר לבקש מהבוט בפרטי פקודה חדשה.")).toBeInTheDocument();
    view.rerender(wrap(qc, tools(VICTOR, "he")));
    expect(screen.getByText("אין פקודת חיבור פעילה. אפשר לבקש מ-Victor בפרטי פקודה חדשה.")).toBeInTheDocument();
    view.rerender(wrap(qc, tools(VICTOR, "en")));
    expect(screen.getByText("No active connection command. Ask Victor privately for a new one.")).toBeInTheDocument();
    view.rerender(wrap(qc, tools(NONE, "en")));
    expect(screen.getByText("No active connection command. Ask the companion privately for a new one.")).toBeInTheDocument();
  });
});

describe("CompanionOrganizerTools", () => {
  it("heading, private chat and the /group sentence follow the bot, in both languages, on a re-render", async () => {
    serve({ command: () => null });
    const qc = client();
    const view = render(wrap(qc, tools(NONE, "en")));
    expect(screen.getByRole("heading", { name: "Companion and Telegram" })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Private companion chat" })).toBeInTheDocument();
    expect(await screen.findByText(/open the private companion chat and send/)).toBeInTheDocument();
    view.rerender(wrap(qc, tools(VICTOR, "en")));
    expect(screen.getByRole("heading", { name: "Victor and Telegram" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Private chat with Victor" })).toBeInTheDocument();
    expect(screen.getByText(/open the private chat with Victor and send/)).toBeInTheDocument();
    expect(screen.getByText(/Victor returns the trip-specific command to paste into your group\./)).toBeInTheDocument();
    view.rerender(wrap(qc, tools(NONE, "he")));
    expect(screen.getByRole("heading", { name: "הבוט וטלגרם" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "שיחה פרטית עם הבוט" })).toBeInTheDocument();
    expect(screen.getByText(/הבוט יחזיר את הפקודה של הטיול להדבקה בקבוצה\./)).toBeInTheDocument();
    view.rerender(wrap(qc, tools(DANA, "he")));
    expect(screen.getByRole("heading", { name: "דנה וטלגרם" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "שיחה פרטית עם דנה" })).toBeInTheDocument();
    expect(screen.getByText(/יש לפתוח את השיחה הפרטית עם דנה ולשלוח/)).toBeInTheDocument();
    expect(screen.getByText(/דנה תחזיר את הפקודה של הטיול להדבקה בקבוצה\./)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("עוזר");
  });
});

describe("CompanionTasks", () => {
  it("the settings button is named for the bot, and for no bot as before", () => {
    const labels: [BotWho, "he" | "en", string][] = [[NONE, "en", "Companion settings"], [VICTOR, "en", "Victor settings"], [NONE, "he", "הגדרות הבוט"], [DANA, "he", "הגדרות דנה"], [VICTOR, "he", "הגדרות Victor"]];
    for (const [bot, lang, label] of labels) {
      render(wrap(client(), <CompanionTasks bot={bot} lang={lang} />));
      expect(screen.getByRole("button", { name: label })).toHaveAttribute("title", label);
      cleanup();
    }
  });
});

describe("through the app: the same bot the chat uses", () => {
  beforeEach(() => { useJsdomBasics(); });
  // The board and the room are not stubbed here: they answer 404 and the pages draw their copy anyway.
  const served = (agent: Record<string, unknown> | undefined, features: Record<string, boolean>) =>
    stubTripFetch(() => ({ config: { ...tripConfig(features), ...(agent ? { agent } : {}) }, today: todayContext(dayItems()), items: dayItems() }));

  it("organizer settings (web_chat on): the heading carries the status name, which only the app's own bot has", async () => {
    served(undefined, { web_chat: true });
    renderTrip({ hash: "#organizer-settings" });
    expect(await screen.findByRole("heading", { name: "Victor and Telegram" })).toBeInTheDocument();
  });

  it("organizer settings: a configured Hebrew name reaches the page in Hebrew and its English name in English", async () => {
    localStorage.setItem("tripLang", "he");
    served({ name: "דנה", name_en: "Dana", gender: "female" }, { web_chat: true });
    renderTrip({ hash: "#organizer-settings" });
    expect(await screen.findByRole("heading", { name: "דנה וטלגרם" })).toBeInTheDocument();
    cleanup();
    localStorage.setItem("tripLang", "en");
    renderTrip({ hash: "#organizer-settings" });
    expect(await screen.findByRole("heading", { name: "Dana and Telegram" })).toBeInTheDocument();
  });

  it("the old board page (web_chat off): the send button names the bot", async () => {
    served({ name: "דנה", name_en: "Dana", gender: "female" }, {});
    renderTrip({ hash: "#companion" });
    const heading = await screen.findByRole("heading", { name: "Your trip conversation" });
    expect(within(heading.closest("section") as HTMLElement).getByRole("button", { name: "Send to Dana" })).toBeInTheDocument();
  });

  it("no name in the config and the status name is 'Hermes': the generic words stay", async () => {
    const base = served({ gender: "female" }, { web_chat: true }).getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      new URL(String(input), "http://trip.test").pathname === "/api/hermes/status"
        ? new Response(JSON.stringify({ identity: { name: "Hermes" }, available: true, ask_in_telegram: false, telegram_username: null, verification_freshness: { open_issues: 0, checked_at: "" } }), { status: 200, headers: { "content-type": "application/json" } })
        : base(input)));
    renderTrip({ hash: "#organizer-settings" });
    expect(await screen.findByRole("heading", { name: "Companion and Telegram" })).toBeInTheDocument();
  });
});
