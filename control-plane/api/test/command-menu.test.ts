import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { publishCommandMenu, routerCommandMenus } from "../src/relay/command-menu.js";
import type { TelegramClient } from "../src/relay/telegram-api.js";

// What the router answers itself (relay/dispatch.ts). Anything else a menu
// offers is a command the command gate refuses.
// `new` is the relay's one pass-through: on a chat bound to a trip it reaches the companion's gateway (relay/start-fresh.ts).
const ROUTER_COMMANDS = new Set(["help", "name", "new", "app", "proactive", "group", "trips", "switch"]);

describe("routerCommandMenus — the menu is the router's, not Hermes's", () => {
  test("every advertised command is one the router handles", () => {
    for (const menu of [...routerCommandMenus(), ...routerCommandMenus({ tripApp: true })]) {
      for (const { command } of menu.commands) {
        assert.ok(ROUTER_COMMANDS.has(command), `${menu.scope}/${menu.languageCode ?? "-"} offers /${command}`);
      }
    }
  });

  test("/name is offered everywhere; /group, /trips and /switch only outside groups", () => {
    // /trips would list trips the rest of a room has no claim to, and a group's
    // binding is the family's — not one member's to /switch.
    for (const menu of routerCommandMenus()) {
      const names = menu.commands.map((c) => c.command);
      assert.ok(names.includes("name"), `${menu.scope} lacks /name`);
      for (const outsideGroups of ["group", "trips", "switch"]) {
        assert.equal(names.includes(outsideGroups), menu.scope !== "all_group_chats", `${menu.scope} /${outsideGroups} placement`);
      }
    }
  });

  test("/new is offered in every scope and language, with a description in the language of the menu", () => {
    for (const menu of [...routerCommandMenus(), ...routerCommandMenus({ tripApp: true })]) {
      const entry = menu.commands.find((c) => c.command === "new");
      assert.ok(entry, `${menu.scope}/${menu.languageCode ?? "-"} lacks /new`);
      assert.ok(entry.description.length >= 3 && entry.description.length <= 256);
      if (menu.languageCode === "he") assert.match(entry.description, /[֐-׿]/);
    }
  });

  test("/reset is accepted by the relay but is not listed: one name in the menu for one action", () => {
    for (const menu of routerCommandMenus()) assert.equal(menu.commands.some((c) => c.command === "reset"), false);
  });

  test("/app is in NO menu until the Mini App is ready - the menus are exactly what they were before #443", () => {
    for (const menus of [routerCommandMenus(), routerCommandMenus({}), routerCommandMenus({ tripApp: false })]) {
      for (const menu of menus) {
        assert.equal(menu.commands.some((c) => c.command === "app"), false, `${menu.scope}/${menu.languageCode ?? "-"} offers /app`);
      }
    }
  });

  test("/app is offered in every scope once ready - the same Open trip button for the chat's own trip", () => {
    for (const menu of routerCommandMenus({ tripApp: true })) {
      assert.ok(menu.commands.some((c) => c.command === "app"), `${menu.scope}/${menu.languageCode ?? "-"} lacks /app`);
    }
    // Only /app differs.
    const without = routerCommandMenus().map((m) => m.commands.map((c) => c.command));
    const withApp = routerCommandMenus({ tripApp: true }).map((m) => m.commands.map((c) => c.command).filter((c) => c !== "app"));
    assert.deepEqual(withApp, without);
  });

  test("/proactive is offered in groups only - it is one group's preference, set there by the organizer", () => {
    for (const menu of routerCommandMenus()) {
      const names = menu.commands.map((c) => c.command);
      assert.equal(names.includes("proactive"), menu.scope === "all_group_chats", `${menu.scope} /proactive placement`);
    }
  });

  test("/done is not offered — it means something only mid-interview", () => {
    for (const menu of routerCommandMenus()) {
      assert.equal(menu.commands.some((c) => c.command === "done"), false, `${menu.scope} offers /done`);
    }
  });

  test("the Hebrew descriptions are actually Hebrew, not English twice", () => {
    for (const menu of routerCommandMenus().filter((m) => m.languageCode === "he")) {
      for (const { command, description } of menu.commands) {
        assert.match(description, /[\u0590-\u05FF]/, `${menu.scope} /${command}`);
      }
    }
  });

  test("each language replaces all three scopes, so no older list outranks ours", () => {
    for (const lang of [undefined, "en", "he"]) {
      const scopes = routerCommandMenus().filter((m) => m.languageCode === lang).map((m) => m.scope).sort();
      assert.deepEqual(scopes, ["all_group_chats", "all_private_chats", "default"], `language ${lang ?? "-"}`);
    }
  });

  test("commands and descriptions fit Telegram's limits", () => {
    for (const menu of routerCommandMenus()) {
      for (const { command, description } of menu.commands) {
        assert.match(command, /^[a-z0-9_]{1,32}$/);
        assert.ok(description.length >= 1 && description.length <= 256);
      }
    }
  });
});

function fakeTelegram(setMyCommands?: TelegramClient["setMyCommands"]): TelegramClient {
  return { setMyCommands } as unknown as TelegramClient;
}

describe("publishCommandMenu", () => {
  test("publishes the /app menus only when told the Mini App is ready - and republishing replaces them", async () => {
    const published = async (options?: { tripApp?: boolean }) => {
      const calls: Parameters<NonNullable<TelegramClient["setMyCommands"]>>[0][] = [];
      await publishCommandMenu(fakeTelegram(async (params) => { calls.push(params); return true; }), () => {}, options);
      return calls;
    };
    for (const call of await published()) assert.equal(call.commands.some((c) => c.command === "app"), false);
    for (const call of await published({ tripApp: false })) assert.equal(call.commands.some((c) => c.command === "app"), false);
    const ready = await published({ tripApp: true });
    assert.equal(ready.length, routerCommandMenus().length);
    for (const call of ready) assert.equal(call.commands.some((c) => c.command === "app"), true);
  });

  test("publishes every menu with a scope object and no blank language_code", async () => {
    const calls: Parameters<NonNullable<TelegramClient["setMyCommands"]>>[0][] = [];
    const ok = await publishCommandMenu(fakeTelegram(async (params) => { calls.push(params); return true; }));
    assert.equal(ok, true);
    assert.equal(calls.length, routerCommandMenus().length);
    assert.ok(calls.every((c) => typeof c.scope?.type === "string"));
    assert.ok(calls.every((c) => c.languageCode === undefined || c.languageCode.length > 0));
  });

  test("a refused or thrown call is counted, never thrown", async () => {
    let n = 0;
    const lines: string[] = [];
    const ok = await publishCommandMenu(fakeTelegram(async () => {
      n += 1;
      if (n === 2) throw new Error("network");
      return n !== 3;
    }), (line) => lines.push(line));
    assert.equal(ok, false);
    assert.equal(n, routerCommandMenus().length, "a failure does not stop the rest");
    assert.match(lines.join("\n"), /"failed":2/);
  });

  test("a client that cannot set menus is a no-op", async () => {
    assert.equal(await publishCommandMenu(fakeTelegram()), false);
  });
});
