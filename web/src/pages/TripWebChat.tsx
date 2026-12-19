import { useMutation, useQueryClient } from "@tanstack/react-query";
import { setTripWebChat, type TripSummary } from "../api";

/**
 * The trip's web chat on or off: the chat button on the trip site, where members talk to each other and to the companion. One switch for
 * this trip, the organizer's own. Shown only to an organizer-side viewer and only once the server has said what the state is
 * (`trip.ui.webChat`): an unknown state draws no control, so the page never offers a switch it cannot read. The server is the boundary.
 */
export function TripWebChat({ trip }: { trip: TripSummary }) {
  const queryClient = useQueryClient();
  const state = trip.ui?.webChat;
  const save = useMutation({
    mutationFn: (enabled: boolean) => setTripWebChat(trip.id, enabled),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["trip", trip.id] }),
  });
  if (typeof state !== "boolean" || !["owner", "organizer"].includes(trip.permissions.role)) return null;
  return (
    <aside className="workflow-card chat-card" id="web-chat">
      <h2>Chat on the trip site</h2>
      <p className="subtle">Members chat with each other and with the companion on the trip's website. Turn it off to hide the chat button and stop the companion answering there.</p>
      <label>
        <input type="checkbox" role="switch" checked={state} disabled={save.isPending} onChange={(event) => save.mutate(event.target.checked)} />
        <span> {state ? "On" : "Off"}</span>
      </label>
      {save.isError && <p role="alert">Could not save. Please try again.</p>}
    </aside>
  );
}
