import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { safeTelegramGroupUrl } from "./external-url";

/**
 * The trip's Telegram group link for any signed-in member (docs/specs/sprint-9/x-web-group-chat.md, D5 and AC-36), from
 * `GET /api/companion/group-link`, which answers `{ group_url }` and nothing else. Asked only when `enabled` (the `web_chat` switch
 * is on and someone is signed in), never polled, and read again at most every few minutes. Anything that is not a `https://t.me/...`
 * link reads as "" so the menu draws no entry; a failed request does the same, quietly, because the link is an extra, not the chat.
 */
export function useTelegramGroupLink(enabled: boolean): string {
  const query = useQuery({
    queryKey: ["group-link"],
    queryFn: () => api<{ group_url: string | null }>("/api/companion/group-link"),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
  return enabled ? safeTelegramGroupUrl(query.data?.group_url) : "";
}
