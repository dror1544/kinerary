# Owner dashboard F3: a model chain per trip and per account

Status: built, in review. Slice F3 of `x-owner-dashboard-full.md`. Builds on F0 (`x-owner-model-settings.md`, the chain per
relay functionality) and F1 (`x-owner-f1-ledger-coverage.md`).

## 1. What it is

The owner can save a model chain for one trip, or for one account, that takes the place of the global chain for that
trip's or that person's calls. Two owner pages show it: the account page and a new trip page. Each shows, per
functionality, the chain in force and where it comes from, with the usage recorded for that account or trip.

It ships inert: with no scoped chain saved, every call is served exactly as on `main`.

## 2. Decisions

Built on the recommended default; each can still change.

| # | Decision | Built as | Why it matters |
|---|---|---|---|
| N3 | Per trip, per account, or both | Both. Account wins over trip. | Per account is honoured only where a call knows the person (section 4). |
| F3-1 | Where global chains live | They stay in `model_task_settings`. The full spec said to move them into `model_bindings`. | Moving them breaks a rollback: an older relay reads `model_task_settings` every 30 seconds and would lose every saved chain. `/model` is unchanged. |
| F3-2 | What decides a call's scope | The trip and person already on the call for the cost ledger (`attribution`). | One source: the chain a call ran on and the row the ledger records cannot disagree. The field was ledger-only; it is now also a routing input, so it must only ever come from a server-resolved session or route. |
| F3-3 | A scoped chain that cannot be built (a provider with no key) | That scope is skipped; the next one down serves the call. | Same rule as a global chain today: a chain with an entry that cannot serve is no chain. |
| F3-4 | More calls now carry the person | Boundary reading, document extraction, image reading and native names pass the interview session's own trip and person. | Without it an account chain reaches two call sites only. Side effect: the ledger attributes those calls to the person where it recorded none before. |

## 3. Behaviour

1. Resolution per call, per functionality: the account's chain, then the trip's, then the global chain, then the
   environment's. The first one that exists **and builds** serves the call.
2. A chain is chosen when the call starts. A change takes effect between calls, within 30 seconds (the relay's poll).
3. Removing a scoped chain returns that functionality, for that trip or account, to the next scope down.
4. A scoped chain passes the same validation as a global one (`validateChain`: allowed runners, forbidden models, the
   group judge's two-entry limit). A model that looks like a key is refused, for a global chain too: the history is
   append-only and a read key is shown the chain.
5. Only the functionalities that are editable globally are editable per scope (`interpret`, `extract_intake`,
   `extract_itinerary`, `read_image`, `group_judge`).
6. At most 200 scoped chains in total. The 201st is refused.
7. Deleting a trip or an account deletes its scoped chains; the history keeps them.
   A retired trip's or a deleted account's chains are no longer served by the relay; they stay on the pages until removed.
8. Companions are not covered: a companion's chain is `companion_model_desired` (F2), global only.

## 4. What each scope reaches

| Call | Functionality | Trip chain | Account chain |
|---|---|---|---|
| Interview answer interpretation | interpret | yes | yes |
| Boundary reply reading | interpret | yes | yes (F3-4) |
| Native names at the opening | interpret | yes (F3-4) | yes (F3-4) |
| Document extraction | extract_intake | yes | yes (F3-4) |
| Image reading | read_image | yes | yes (F3-4) |
| Itinerary extraction in the relay | extract_itinerary | yes | yes |
| Itinerary extraction in the interview sidecar | extract_itinerary | no | no |
| Group judge | group_judge | yes | no |
| Plan review | plan_review | no | no |

- The sidecar builds the environment's runner per call and reads no saved chain at all, global included. Unchanged here.
- The group judge's sender is not a resolved account, on purpose.
- Plan review is not switchable.

The pages say this: a functionality a scope cannot reach is shown as not editable for it, with the reason.

## 5. Contracts

### Database (`20261223100000_model_bindings.sql`, rollback compatible)

- `model_bindings (scope 'trip'|'user', scope_id, task, runner, model, fallbacks jsonb, changed_by, changed_at)`,
  primary key `(scope, scope_id, task)`. `trip_id` / `user_id` generated from the pair carry the foreign keys, with
  `ON DELETE CASCADE`.
- `model_binding_history`: append-only, one row per save or removal, runner and model both null for a removal. No
  foreign key.
- `changed_by` is `sha256:<hex>` of `owner:<owner id>`, as for a global chain.

### Store (`control-plane/api/src/model-bindings.ts`)

- `loadScopedBindings(db)` returns `{ trip: Map<tripId, Map<task, TaskBinding>>, user: Map<userId, Map<task, TaskBinding>> }`.
- `setScopedBinding(db, { scope, scopeId, task, binding | null, changedBy })`: one transaction, row and history.
  Refuses with `TooManyBindingsError` over the limit.
- `listScopedBindings(db)`: every row, for the pages.

### Runner (`model-task-settings.ts`)

- `SwitchableRunner.applyScoped(scoped)` swaps the scoped chains, as `apply` does the global ones.
- `run(req)` resolves from `req.attribution` in the order of section 3.
- `effective(task, who?)` answers with source `account | trip | override | environment | none`.
- Built runners are memoised per task and chain, so a scoped chain equal to a global one shares its runner.
- `describeFor(runner, task, who)` answers what a call for that trip and person is pinned to. The runner's own
  `describe` stays the global answer (the relay's report is per functionality). Whatever gates on or keys by the model
  asks `describeFor`: the key a document reading is filed under, "can this trip read images", and the group judge's
  clocks, recorded model and fallback.
- A call served by a scoped chain says which model served it, so the ledger records that model and not the global one.
- The 30-second refresh loads both together or neither; a failed read keeps what is in force. A scoped codex entry is checked by the same
  isolation probe as a global one.

### Owner API

All under the host gate. Reads need a read key or a session; writes need an act key or a session, pass the save rate
limit (6 a minute) and write one audit row.

| Route | Answer |
|---|---|
| `GET /v1/owner/models/bindings` | Every scoped chain: scope, id, a label (trip slug or the account's given name), task, chain, when. |
| `GET /v1/owner/models/bindings/trip/:tripId` | Per functionality: `own` chain or null, the chain in force, `source` (`trip`, `global`, `environment`, `none`, `unknown`), `editable`, `reason` when not. 404 for an unknown trip. |
| `GET /v1/owner/models/bindings/account/:userId` | The same with `source` `account` first, plus each of the account's trips that has its own chain. The account's chain in force does not fold the trip level in: it differs per trip. 404 for an unknown account. |
| `PUT /v1/owner/models/bindings/:scope/:id/:task` | Body `{ chain }`. Saves. 400 for a bad chain, 404 for an unknown trip, account or functionality, 409 `too_many_bindings`. |
| `DELETE /v1/owner/models/bindings/:scope/:id/:task` | Removes. 204 whether or not one existed; audited only when one did. 400 `not_editable` for a functionality that is never set per scope, as the global route answers. |

- Audit actions: `owner.model_binding.set`, `owner.model_binding.cleared`; the target is the scope and id, the
  evidence the task and the chain. The read uses `owner.read.models`.
- `source` is worked out from the database (the saved rows), and `environment` from the relay's own report, as on the
  Models page. The relay's report stays per functionality.
- No route serves a companion profile name, a chat id or anything a member wrote.
- A retired trip's or a deleted account's chains still count toward the 200, so they stay listed and removable; no new
  chain can be saved for them, and a deleted account's name is not served.
- Refusals spend none of the six writes a minute. The limit is one budget for both scopes, apart from the companions'
  and the provider keys'.

### Pages

- **Account page** (`/owner/accounts/:id`): a Models section (chain per functionality, source, edit, remove) and a
  Usage section (calls, tokens, cost by functionality and by trip, from the existing usage report filtered to the
  account). The usage heading says "attributed to this person": most calls record no person.
- **Trip page** (`/owner/trips/:id`, new; the Trips list links to it): the same two sections for the trip.
- **Models page**: a "Per trip and per account" list of every scoped chain, each linking to its page.
- The pages show what is saved. A saved chain the relay cannot build (a provider with no key) is skipped (F3-3) and
  the page does not yet say so; the page states the rule in words. Follow-up: a per-scope check against the relay.
- The chain editor is the Models page's own, shared.

## 6. Acceptance

- AC-21 A chain saved for one trip serves that trip's calls at every call site section 4 marks "yes", and no other
  trip's. Removing it returns the trip to the global chain.
- AC-21a An account's chain serves that person's calls over their trip's chain, at the call sites marked "yes".
- AC-22 The account page shows each functionality's chain with its source (account, trip, global, environment).
- AC-F3-1 With no scoped chain saved, every call resolves exactly as before this change.
- AC-F3-2 A scoped chain whose entry cannot be built does not serve; the next scope does.
- AC-F3-3 A write is refused without act scope, for an unknown trip or account, for a chain a global save would
  refuse, and over the rate limit; each accepted write leaves one audit row and one history row.
- AC-F3-4 The trip and person a call is resolved under come only from a server-side session or route, never from
  message text.
- AC-F3-5 Rolling back to the release before this one leaves every global chain in force.

## 7. Test plan

- Runner unit tests: resolution order, AC-F3-1 (first), AC-F3-2, memo sharing, `effective` sources, refresh keeps the
  old chains on a failed read.
- Store and route DB tests: AC-F3-3, cascade on delete, the 200 limit, history append-only.
- Call-site tests: each "yes" row of section 4 passes the session's trip and person.
- Page tests: sources shown, save and remove, the not-editable reason, the usage label.
- Boundary review with live requests: callers by route, audit, rate limit, AC-F3-4.

## 8. Deploy

A migration (compatible) and relay behaviour: risk-class. The deploy starts nothing: the relay reads an empty table.
A scoped chain exists only once the owner saves one. Undo: remove the scoped chains from the pages, or roll back.
