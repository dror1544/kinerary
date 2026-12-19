/**
 * What the relay's router knows about one inbound message, reduced to the
 * assistant-event vocabulary — pure, and carried on a `DispatchDecision` so
 * `dispatch.ts` keeps its property of performing no I/O of its own beyond the
 * lookups it already makes. `poller.ts` does the emitting.
 *
 * **This records the relevance gate's result; it never re-decides it.**
 * `addressed` comes from dispatch, which got it from `addressing.ts` and the
 * reply-capture window. `classifyTrigger` only names WHICH of the gate's
 * reasons applied, using the gate's own exported predicates in the gate's own
 * order — so it cannot disagree with the gate about whether a message was
 * addressed, only (if the two ever drift) fail to name why, which it reports
 * as `unclassified` rather than guessing.
 */
import { mentionsName, mentionsUsername } from "../relay/addressing.js";
import {
  boundedCount,
  channelTypeOf,
  lengthBucketOf,
  mediaKindOf,
  requesterRoleOf,
  type ChannelType,
  type LengthBucket,
  type Platform,
  type MediaKindClass,
  type JudgeFallbackReason,
  type RequesterRole,
  type TriggerType,
} from "./contract.js";

/**
 * What the group judge decided about this message (relay/group-judge.ts), as
 * metadata: the outcome, how long it took, which model, how sure it was. No
 * text. Present only on a message the judge was actually asked about.
 */
export interface JudgeFacts {
  outcome: "judge_yes" | "judge_no" | "judge_fallback";
  latencyMs: number;
  /** The configured model id, or null when the runner would not say. */
  model: string | null;
  /** 0..100, for yes and no. */
  confidencePct?: number;
  /** A yes the model gave with less confidence than the threshold - recorded as judge_no. */
  belowThreshold?: boolean;
  fallbackReason?: JudgeFallbackReason;
}

/**
 * An organizer changed a group's proactive level (`/proactive N`). Counts only:
 * the trip, the new level and which way it moved - no chat, no person.
 */
export interface LevelChangeFacts {
  tripId: string;
  level: 1 | 2 | 3;
  direction: "raised" | "lowered";
}

/** The analytics descriptor a decision carries when assistant events are on. */
export interface InboundFacts {
  tripId: string;
  channelType: ChannelType;
  /** Which transport carried it (the turn's own platform). Absent where a caller does not say: the event then carries null. */
  platform?: Platform;
  triggerType: TriggerType;
  requesterRole: RequesterRole;
  mediaKind: MediaKindClass;
  lengthBucket: LengthBucket;
  /** An unaddressed document the router kept for its sender's next addressed message. */
  documentHeld?: boolean;
  /** Earlier documents this addressed message brought along (held + replied-to). */
  attachmentsJoined?: number;
  /** Documents the turn carries to its handler, joined ones included. */
  documents?: number;
  /** The judge's decision about this message, when it was asked. */
  judge?: JudgeFacts;
  /**
   * IN MEMORY ONLY, never a field of any event: which chat and which sender this
   * message was, so the emitter can notice that the same sender's next message,
   * a moment after a judge_no, did address the assistant by name (the judge's
   * "missed" proxy). They live in the emitter's bounded maps exactly as the
   * chat key of a reply does, and `enqueue` builds every event field by field,
   * so nothing here can reach a row.
   */
  chatKey?: string;
  senderKey?: string;
}

export interface TriggerInput {
  /** The gate's verdict. Authoritative. */
  addressed: boolean;
  /** The one-shot reply window claimed this message (migration 0053). */
  capturedAsReply: boolean;
  /** The sender is the assistant's current conversation partner in this group, inside the window. */
  capturedByConversation?: boolean;
  /** The group judge said yes to a message every rule above had refused. */
  capturedByJudge?: boolean;
  /** The MAPPED wire type the gate itself saw (`dm`, `group`, …). */
  chatType: string | undefined;
  text: string;
  assistantNames: readonly string[];
  botUsername?: string;
  isReplyToAssistant: boolean;
}

/**
 * Which of the gate's reasons applied. A DM is `dm` even when a reply window
 * was open in it: the window changes nothing in a DM, which is addressed by
 * construction.
 */
export function classifyTrigger(input: TriggerInput): TriggerType {
  if (!input.addressed) return "not_addressed";
  if (input.chatType === "dm") return "dm";
  if (input.capturedAsReply) return "reply_window";
  if (input.isReplyToAssistant) return "reply_to_bot";
  if (mentionsUsername(input.text, input.botUsername)) return "mention";
  if (input.assistantNames.some((name) => mentionsName(input.text, name))) return "name";
  // Admitted by none of the gate's own predicates, only by the sender being the
  // assistant's current conversation partner (dispatch computes it last, and
  // only when every route above refused, so the order here cannot misname it).
  if (input.capturedByConversation) return "conversation_window";
  // Same reasoning, one step later: the judge is asked last of all.
  if (input.capturedByJudge) return "judge";
  return "unclassified";
}

export interface FactsInput {
  tripId: string;
  /** The turn's platform, passed through to the event untouched. */
  platform?: Platform;
  /** Telegram's own `chat.type` (`private`, `group`, `supergroup`, …), NOT the mapped wire type — see channelTypeOf. */
  telegramChatType: string | undefined;
  trigger: TriggerType;
  /** `trip_person_links.role` for the sender, or null when they are not linked. */
  linkRole: string | null | undefined;
  /** The message's own attachment kind (`Attachment.kind`), or null. */
  attachmentKind: string | null | undefined;
  /** Length of what the person wrote — text or caption — before anything is prefixed to it. */
  textLength: number;
}

export function inboundFacts(input: FactsInput): InboundFacts {
  const requesterRole = requesterRoleOf(input.linkRole);
  return {
    tripId: input.tripId,
    channelType: channelTypeOf(input.telegramChatType, requesterRole),
    ...(input.platform ? { platform: input.platform } : {}),
    triggerType: input.trigger,
    requesterRole,
    mediaKind: mediaKindOf(input.attachmentKind),
    lengthBucket: lengthBucketOf(input.textLength),
  };
}

export { boundedCount };
