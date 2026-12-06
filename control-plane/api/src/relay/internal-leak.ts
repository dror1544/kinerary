/**
 * Stops the interviewer's internal vocabulary reaching the organizer.
 *
 * The agent is told, in several places and increasingly bluntly, not to
 * narrate its own plumbing. It keeps doing it anyway — the wording that
 * prompted this arrived mid-interview on 2026-09-04 run 5, in Hebrew, from a
 * model that had been swapped mid-run:
 *
 *     `bot_gender`, `bot_tone` ו-`bot_proactive` עדיין ב-optionalRemaining —
 *     הבחירה שנלחצה עוד לא נרשמה. אשאל על `trip_pace` בינתיים, ואת שאלות
 *     הכפתורים הנותרות ישאל הראוטר.
 *
 * Field ids, a tool's response shape, and "the router" as a separate speaker,
 * read out to a non-technical person who asked about a family holiday. A
 * prompt rule cannot be relied on for this: it has been written three times
 * now and each new model finds a new way around it.
 *
 * WHAT THIS DOES, AND WHAT IT DELIBERATELY DOES NOT
 *
 * It suppresses a message that names internal machinery, and says so in the
 * log. It does NOT rewrite one: a half-redacted sentence is worse than a
 * missing one, because the organizer is left responding to something
 * incoherent. Silence is safe here in a way it would not have been before the
 * router owned the questions — the questions arrive regardless, so a dropped
 * narration costs a pleasantry, not the interview.
 *
 * The list is deliberately narrow: identifiers no organizer would ever type in
 * conversation about their own trip. "Router" is not on it in English —
 * someone might genuinely discuss a wifi router — but its Hebrew
 * transliteration is, because "הראוטר" in a trip interview is only ever this
 * system talking about itself.
 *
 * Three lists, three leak kinds: the agent describing its own plumbing
 * (INTERNAL_TERMS, below), the harness describing its own scheduling
 * (GATEWAY_STATUS_PHRASES) and the harness asking for approval
 * (APPROVAL_PROMPT_PHRASES). All reach the organizer through the same door,
 * so all are stopped at it; the verdict's `kind` says which, because only a
 * gateway notice leaves the companion's turn still running (see LeakKind).
 */
import { INTAKE_QUESTIONS } from "../interview.js";

/** Tool and field names that only ever appear when the agent is describing itself. */
const INTERNAL_TERMS: readonly string[] = [
  "optionalRemaining",
  "nextQuestion",
  "pendingAsk",
  "ui_state",
  "submit_answer_for_chat",
  "get_interview_for_chat",
  "ask_question_for_chat",
  "show_summary_for_chat",
  "set_interview_language_for_chat",
  "confirm_intake",
  "start_interview",
  "intake_sessions",
  "הראוטר",
  "הרואטר",
];

/**
 * The gateway's own busy-acknowledgement sentences.
 *
 * A different leak class from the list above, and worth its own constant: it
 * is not the agent narrating itself, it is the HARNESS narrating itself. When
 * an inbound message arrives while a run is active, the Hermes gateway sends
 * the chat a status line of its own — and on 2026-09-05 run 13 an organizer
 * who had just answered the question they were asked got back:
 *
 *     ↪ Redirected current run. I'll adjust using your correction.
 *
 * There was no correction. They answered. The router had handed their reply
 * to an agent that was already mid-run, and the gateway announced its own
 * scheduling decision as though it were a reply — telling the organizer, in
 * English, in a Hebrew interview, that something they did not do had happened.
 *
 * `display.busy_ack_enabled: false` in the trip-intake profile turns these off
 * at the source, which is the actual fix. This is the fail-safe: the profile
 * is not version controlled, the ack is on by default, and one `config.yaml`
 * reset would put it back with nothing to catch it. Matching the sentences is
 * safe because they are fixed English strings about runs and subagents —
 * nothing an organizer discussing a family holiday would ever write.
 */
const GATEWAY_STATUS_PHRASES: readonly string[] = [
  "redirected current run",
  "steered into current run",
  "interrupting current task",
  "queued for the next turn",
  "subagent working",
  "compressing context",
  // The harness announcing its own INFRASTRUCTURE, reported live on
  // 2026-09-10 from a family trip companion:
  //
  //     🔄 Switched to fallback model: gpt-5.4-mini via openai-codex →
  //        claude-haiku-4-5-20251001 via anthropic
  //
  // A provider failed over. That is a fact about our billing and our vendors,
  // narrated to someone asking about their holiday — and it names the models
  // behind the assistant, which is the one thing the persona is not supposed
  // to be. Matching is on the fixed English stems the gateway emits; no
  // organizer discussing a trip writes "switched to fallback model".
  "switched to fallback model",
  "falling back to model",
  "switching to model",
  "retrying with model",
  // The gateway's own setup chatter on a fresh chat — a home channel being
  // registered is plumbing, and it arrives as the FIRST thing a family sees.
  "sethome",
  "/sethome",
  "home channel set",
  "set as home channel",
  // (The harness asking a FAMILY for permission to run a command is not in
  // this list: it ends the turn, so it is APPROVAL_PROMPT_PHRASES, below.)
  // Hermes's own housekeeping notice after it raises a Codex compaction
  // threshold (#65), seen in the FIRST group reply of every new companion:
  //
  //     ℹ Codex gpt-5.6-terra caps context at 272K, so auto-compaction was
  //       raised to 85% (from 50%) to use more of the window before
  //       summarizing.
  //       Opt back out: hermes config set compression.codex_gpt55_autoraise false
  //
  // It names the model and vendor behind the assistant and hands a family a
  // runtime command. Source fix: `compression.codex_gpt55_autoraise_notice:
  // false` in the companion overlay; this covers companions rendered before
  // it, and a reworded notice that keeps one of these stems. All three are
  // fixed English the harness emits — "hermes config set" and the config key
  // are not words a family writes about a holiday.
  "auto-compaction was raised",
  "codex_gpt55_autoraise",
  "hermes config set",
  // Hermes warning that a context file was cut, seen by a staging organizer on
  // 2026-10-29 as a message of its own from a new companion:
  //
  //     ⚠️  Context file SOUL.md TRUNCATED: 51390 chars exceeds limit of
  //         48000 — trim the file, pin a larger context_file_max_chars, …
  //
  // Source fix: `context_file_max_chars` and
  // `display.suppress_warning_notifications` in the companion overlay; this
  // covers companions rendered before them.
  "context_file_max_chars",
  "context file soul.md",
  // What Hermes 4097709b0c (the revision test/fixtures/hermes-mirror.json
  // pins, and the one the VM runs once the patch set is applied) says in
  // place of the wording above. The stems above are KEPT for one release:
  // an older gateway may still be running during a rollback, and a stem is
  // only ever removed after the fixture proves the old wording is gone.
  // `test/hermes-mirror.test.ts` (AC-2) renders every approval and status
  // string in the fixture and fails, by name, on one this list misses;
  // recapture with scripts/capture-hermes-mirror.py after a Hermes bump.
  //
  // (The approval prompt's new wording is in APPROVAL_PROMPT_PHRASES.) What
  // follows an approval that nobody answered is a notice, not a prompt: the
  // command was NOT run and the turn goes on without it:
  //
  //     ⌛ Approval timed out after 5 minutes — the command was not run. …
  "approval timed out after",
  // The provider-failover notice is reworded too:
  //     ⚠️ Model fallback: <model> via <provider> unavailable (<reason>);
  //     using <model> via <provider>.
  "model fallback:",
  // The truncation warning names the file it cut; SOUL.md is the one that
  // matters here, but the sentence is the same for any context file.
  "chars exceeds limit of",
  // Hermes's periodic "still working" heartbeat (gateway/run_turn.py,
  // `_run_agent_notify_long_running`, locale key gateway.progress.working_heartbeat,
  // every `agent.gateway_notify_interval` = 180 s by default):
  //
  //     ⏳ Working — 3 min — web_search
  //
  // It names a TOOL, and it arrived through `send` like an answer, so a turn a minute
  // past its third minute would have had it delivered as the reply (and the room's turn
  // closed on it). Source fix: `agent.gateway_notify_interval: 0` in the
  // companion overlay; this covers companions rendered before it (`merge_overlay` never
  // fills a block a profile already has). The English stem only: Hermes's UI language
  // (`display.language`) defaults to "en" and the overlay does not change it; a shape rule
  // for the other locales would also swallow a real answer that starts with an hourglass.
  "⏳ working —",
];

/**
 * The harness asking a FAMILY for permission to run a shell command: a leak whose message ENDS the turn (it waits for a person).
 *
 * Its own list, apart from GATEWAY_STATUS_PHRASES, because the relay treats the two differently. A status line is said while the
 * companion's turn is still running, and dropping it must change nothing (connector.ts: the turn's slot, the group's pending
 * question and the reply count are all left alone). An approval prompt is where the turn stops: nobody in a room can usefully
 * answer it, so it is dropped and the turn is settled as silent, as it was before the lists were split. A prompt that is never
 * answered would otherwise hold a web room's slot until HOLD_MS.
 *
 * Live 2026-09-12, in the family group, in answer to a question about the trip:
 *
 *     ⚠️ Dangerous command requires approval:
 *     cd /opt/data/profiles/japan2026 && python3 -c "…mcp call trip-mcp…"
 *     Reply /approve to execute this one operation, /approve session …
 *
 * Two failures in one message, and the leak is the smaller of them: the companion had no trip-mcp tools (its gateway parked the
 * server at startup) and was improvising a shell command to reach them. The source fixes are elsewhere — the bridge restart in
 * companion-install-host.sh, and `agent.disabled_toolsets` in the companion overlay. This is the fail-safe, because an approval
 * prompt is never something a family can usefully answer and the words are the harness's own.
 */
const APPROVAL_PROMPT_PHRASES: readonly string[] = [
  "requires approval",
  "reply /approve",
  "/approve session",
  "/approve always",
  "security scan —",
  // What Hermes 4097709b0c (the revision test/fixtures/hermes-mirror.json pins) says in place of the wording above; the old stems
  // are KEPT for one release (a rollback may run an older gateway). The prompt is now built from catalog keys, no longer the one
  // sentence "Dangerous command requires approval":
  //
  //     ⚠️ **Hermes wants to run a command that needs your OK**
  //     ```…```  Why it was flagged: …
  //     Reply `/approve` to run it once, `/approve session` to allow this
  //     pattern …, or `/deny` to cancel.
  //     If you don't answer within 5 minutes it will NOT run.
  //
  // and a smart-deny prompt offers only once/deny, so "/approve session" is not guaranteed to appear — each part is a stem of its
  // own. `test/hermes-mirror.test.ts` (AC-2) fails, by name, on a fixture string no list catches.
  "wants to run a command that needs your ok",
  "reply `/approve`",
  "`/deny` to cancel",
  "if you don't answer within",
  "smart deny",
];

/**
 * A question id counts only when it appears as an identifier — backticked, or
 * standing alone amid other machinery. `dietary` and `timezone` are ordinary
 * words in both languages, so matching them bare would suppress real sentences.
 */
const QUESTION_ID_PATTERN = new RegExp(
  "`(" + INTAKE_QUESTIONS.map((q) => q.id).join("|") + ")`",
  "u",
);

/**
 * WHICH KIND of leak a suppressed message was. The relay drops all three, and for the first two settles the turn as before; only
 * a gateway notice leaves the turn alone.
 *
 *   content          what the model wrote: a tool name, a field id, the router by name. The message was the turn's answer, wrongly
 *                    worded; suppressing it ends the turn (silence).
 *   approval_prompt  the harness waiting for a person to approve a command. The turn has stopped there and nobody in a room can
 *                    answer, so it is settled as silent too (unchanged: decided 2026-12-05, see APPROVAL_PROMPT_PHRASES).
 *   gateway_notice   the harness reporting on itself while the turn is STILL RUNNING: a busy acknowledgement, a model fallback, a
 *                    home-channel hint, a compaction or truncation notice. It is not the companion's answer in any sense, so
 *                    suppressing it must change nothing about the turn (connector.ts). Seen live 2026-12-05: a "sethome" notice
 *                    ahead of a real answer that came 66 s later marked the member's message "did not answer".
 *
 * Precedence is content > approval_prompt > gateway_notice: a message that matches several is the most consequential kind. An
 * approval prompt quotes the command it wants to run, which can contain a notice stem; a notice stem inside text the model wrote
 * is the model's message. A message that ONLY matches notice stems is a notice.
 */
export type LeakKind = "content" | "approval_prompt" | "gateway_notice";

/**
 * A discriminated union, so a leak with no kind (or no term) is a type error, not a message that quietly gets one treatment.
 * `term` is what matched, for the log; never the message itself — that is the organizer's.
 */
export type LeakVerdict =
  | { leaks: false }
  | { leaks: true; term: string; kind: LeakKind };

export function detectInternalLeak(text: string): LeakVerdict {
  if (!text) return { leaks: false };
  const lowered = text.toLowerCase();
  for (const term of INTERNAL_TERMS) {
    if (lowered.includes(term.toLowerCase())) return { leaks: true, term, kind: "content" };
  }
  const idMatch = QUESTION_ID_PATTERN.exec(text);
  if (idMatch) return { leaks: true, term: `\`${idMatch[1]}\``, kind: "content" };
  for (const phrase of APPROVAL_PROMPT_PHRASES) {
    if (lowered.includes(phrase)) return { leaks: true, term: phrase, kind: "approval_prompt" };
  }
  for (const phrase of GATEWAY_STATUS_PHRASES) {
    if (lowered.includes(phrase)) return { leaks: true, term: phrase, kind: "gateway_notice" };
  }
  return { leaks: false };
}

/**
 * Whether the agent's own wording is in the language the interview is being
 * held in.
 *
 * The interviewer is told, firmly and repeatedly, to hold one language for the
 * whole conversation. It mostly does — and then a provider rate-limits, the
 * fallback model takes over mid-interview, and the organizer starts getting
 * English in a Hebrew conversation. Run 15 reported exactly that: "some of the
 * messages from the bot came in English."
 *
 * The router's own copy is fully localised, so this only ever concerns text the
 * AGENT supplied — a `say`, or the phrasing it attached to a question it
 * nominated. When that text is in the wrong language the router has a correct
 * translation of its own to fall back on, which is better than passing through
 * a sentence the organizer cannot read.
 *
 * Deliberately crude, and only in the direction that is safe. A Hebrew
 * interview whose agent text contains NO Hebrew letters at all is wrong —
 * place names, confirmation numbers and the odd English word are normal, but a
 * whole sentence without a single Hebrew character is not a sentence in
 * Hebrew. The reverse is not checked: Hebrew appearing in an English interview
 * is far more likely to be a traveller's name than a language slip.
 */
export function agentTextIsInLanguage(text: string, language: string): boolean {
  if (language !== "he") return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  return /[\u0590-\u05FF]/.test(trimmed);
}
