// The room's Bot behavior as the dock holds it (spec D11; chat-api.ts has the rule and the two calls).
//
// ONE query, under the chat's own key prefix: live-updates.ts refetches whatever is under ["chat"] when the room's revision moves, and the
// site writes the setting on the room's state row (the `chat` revision), so a change an organizer makes reaches every open dock without a
// reload. A site that cannot answer reads as `default` (chat-api.ts `getBotBehavior`), so a dock on an older site behaves as it always has.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "./api";
import { getBotBehavior, putBotBehavior, type BotBehavior } from "./chat-api";

export const BEHAVIOR_KEY = ["chat", "settings"] as const;

/** A site that does not know the route (404), is switched off (409) or refuses the page's session is not coming back: no retry. Anything else is tried again. */
const permanent = (error: unknown) => error instanceof ApiError && [401, 403, 404, 409].includes(error.status);

export function useBotBehavior() {
  const client = useQueryClient();
  // A failed REFRESH keeps the last answer (react-query keeps `data` through an error), so a bad moment on the network never moves a room
  // from `quiet` or `judge` to ON. Only a dock that has never had an answer falls back to `default`, below.
  const query = useQuery({ queryKey: BEHAVIOR_KEY, queryFn: getBotBehavior, retry: (count, error) => !permanent(error) && count < 2, staleTime: 30_000 });
  const change = useMutation({
    mutationFn: (value: BotBehavior) => putBotBehavior(value),
    onSuccess: (saved) => { client.setQueryData(BEHAVIOR_KEY, saved); },
    // The page asks again: whatever the site holds is what the radios show, not what was clicked.
    onError: () => { void client.invalidateQueries({ queryKey: BEHAVIOR_KEY }); },
  });
  return {
    /** What the site says; `default` until it has answered, because that is what an unanswered room has always been. */
    behavior: (query.data ?? "default") as BotBehavior,
    answered: query.data !== undefined,
    change: (value: BotBehavior) => change.mutate(value),
    saving: change.isPending,
    failed: change.isError,
  };
}
