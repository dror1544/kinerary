// "Flights" on the organizer's board (docs/specs/sprint-9/x-flight-status-watch.md, AC-26): two switches, both on by default.
//   - "Check flight status on flight days": the site watches each flight from 24 hours before it leaves, and shows what changed.
//     Off: nothing is checked, by the watcher or when a page opens, and the group hears nothing.
//   - "Tell the group about flight changes": the assistant posts one line per flight to the trip's group. Off: the site still checks
//     and shows changes; the group hears nothing. Turning it back on starts from then (no backlog); disabled while the check is off.
// Shown by the Organizer settings page only to an organizer, and only while the trip's switch `flight_status_watch` is on. The server
// is the boundary that matters: PATCH /api/settings refuses a member and the agent key. A site with no flight provider says so.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { SETTINGS_KEY, type TripSettings as Settings } from "./trip-settings";

export function FlightSettings({ lang }: { lang: "en" | "he" }) {
  const he = lang === "he";
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: SETTINGS_KEY, queryFn: () => api<Settings>("/api/settings") });
  const save = useMutation({
    mutationFn: (body: { flight_status_check?: boolean; flight_group_report?: boolean; flight_gate_report?: boolean }) => api<Settings>("/api/settings", { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: (stored) => { queryClient.setQueryData(SETTINGS_KEY, stored); void queryClient.invalidateQueries({ queryKey: ["flights"] }); },
  });
  // Until the site has answered, the state is unknown, and an unknown state shows no control.
  const data = settings.data;
  if (!data || typeof data.flight_status_check !== "boolean" || typeof data.flight_group_report !== "boolean") return null;
  return (
    <div className="flight-settings">
      {data.flight_status_provider ? null : (
        <p className="flight-settings-note">{he ? "אין עדיין מקור למצב טיסות בטיול הזה, ולכן המתגים האלה עוד לא משנים דבר." : "This trip has no flight status source yet, so these switches do not change anything for now."}</p>
      )}
      <div className="group-line-toggle">
        <label>
          <input type="checkbox" role="switch" checked={data.flight_status_check} disabled={save.isPending}
            onChange={(event) => save.mutate({ flight_status_check: event.target.checked })} />
          <span>{he ? "לבדוק מצב טיסות ביום הטיסה" : "Check flight status on flight days"}</span>
        </label>
        <small>{he ? "מ-24 שעות לפני ההמראה: שער, טרמינל, שעות וביטולים, באתר." : "From 24 hours before departure: gate, terminal, times and cancellations, on the site."}</small>
      </div>
      <div className="group-line-toggle">
        <label>
          <input type="checkbox" role="switch" checked={data.flight_group_report} disabled={save.isPending || !data.flight_status_check}
            onChange={(event) => save.mutate({ flight_group_report: event.target.checked })} />
          <span>{he ? "לעדכן את הקבוצה על שינויים בטיסה" : "Tell the group about flight changes"}</span>
        </label>
        <small>{he ? "הודעה אחת לכל טיסה בקבוצת הטיול. כבוי: הבדיקה והאתר ממשיכים, והקבוצה לא מקבלת הודעה." : "One message per flight in the trip's group. Off: the site keeps checking and showing changes, and the group hears nothing."}</small>
      </div>
      <div className="group-line-toggle">
        <label>
          <input type="checkbox" role="switch" checked={data.flight_gate_report === true} disabled={save.isPending || !data.flight_status_check || !data.flight_group_report}
            onChange={(event) => save.mutate({ flight_gate_report: event.target.checked })} />
          <span>{he ? "לעדכן את הקבוצה גם על שינוי שער" : "Also tell the group about gate changes"}</span>
        </label>
        <small>{he ? "כבוי כברירת מחדל: שינוי שער, טרמינל ומזוודות מופיע באתר, והקבוצה מקבלת הודעה רק על שינוי שעה, ביטול או הסטה." : "Off by default: gate, terminal and baggage changes show on the site, and the group is told only about a time change, a cancellation or a diversion."}</small>
      </div>
      {save.isError ? <p role="alert">{he ? "השמירה נכשלה. נסו שוב." : "Could not save. Please try again."}</p> : null}
    </div>
  );
}
