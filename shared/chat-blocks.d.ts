// Type declarations for chat-blocks.js, so control-plane/api's TypeScript build (rootDir: src, no allowJs) can resolve the
// registry's types without compiling it. Same arrangement as feature-switches.d.ts; keep in sync by hand.

export type ChatBlockTargetType = "day" | "item" | "booking" | "place";
export type ChatBlockAction = "navigate" | "ride" | "call" | "open_booking" | "open_confirmation" | "show_day";

export interface ChatBlockTarget { type: ChatBlockTargetType; id: string }
/** `at`: the offset (UTF-16 units) in the cleaned text where the token stood; optional, a hint for where to draw the block. */
export type ChatBlock =
  | { type: ChatBlockTargetType; id: string; at?: number }
  | { type: "action"; action: ChatBlockAction; id: string; target: ChatBlockTarget; at?: number };

export declare const MAX_BLOCKS: number;
export declare const TARGET_TYPES: Readonly<Record<ChatBlockTargetType, (id: unknown) => boolean>>;
export declare const ACTIONS: Readonly<Record<ChatBlockAction, readonly ChatBlockTargetType[]>>;
export declare function scanTokens(text: unknown): Array<{ start: number; end: number; block: ChatBlock; repeat: boolean }>;
export declare function parseBlocks(text: unknown): { text: string; blocks: ChatBlock[] };
export declare function isValidBlock(block: unknown): boolean;
export declare function canonicalBlock(block: unknown): ChatBlock | null;
export declare function canonicalBlocks(list: unknown, textLength?: number): ChatBlock[];
export declare function hashFor(block: unknown): string | null;
export declare function validDate(value: unknown): boolean;
export declare function encodePlace(text: string): string;
export declare function placeText(value: unknown): string | null;
export declare function placeSearchUrl(block: unknown): string | null;
