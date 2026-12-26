import { useState } from "react";
import { RESET_WORDS, sendPasswordReset, type PasswordResetFacts, type ResetOutcome } from "./account-reset-api";

/** Outcomes after which another press would only repeat what was just said. */
const FINAL: ResetOutcome[] = ["sent", "too_soon", "no_email"];

/**
 * "Send a password reset email" on the owner's account page. Nothing at all while the switch is off; one muted line when the account has
 * no email sign-in; otherwise a quiet button that asks first (inline, never `window.confirm`) and then says what happened in one line.
 * The owner never sees an address, a token or a link: the person gets the ordinary reset mail and chooses their own password.
 */
export function AccountReset({ accountId, facts }: { accountId: string; facts: PasswordResetFacts }) {
  const [step, setStep] = useState<"idle" | "asking" | "sending">("idle");
  const [outcome, setOutcome] = useState<ResetOutcome | null>(null);
  if (!facts.enabled) return null;
  if (!facts.available) return <p className="subtle reset-line">This account does not sign in with email, so there is no password to reset.</p>;

  async function send() {
    setStep("sending");
    const result = await sendPasswordReset(accountId);
    setOutcome(result);
    setStep("idle");
  }

  return (
    <div className="account-reset">
      {step === "idle" && !(outcome && FINAL.includes(outcome)) ? (
        <button type="button" className="text-button" onClick={() => { setOutcome(null); setStep("asking"); }}>Send a password reset email</button>
      ) : null}
      {step !== "idle" ? (
        <div className="ops-confirm" role="group" aria-label="Confirm password reset email">
          <p>Send this person a password reset email? They choose the new password; you never see it.</p>
          <div className="button-row">
            <button type="button" className="button button-small ops-primary" disabled={step === "sending"} onClick={() => void send()}>{step === "sending" ? "Sending…" : "Send"}</button>
            <button type="button" className="button button-quiet button-small" disabled={step === "sending"} onClick={() => setStep("idle")}>Cancel</button>
          </div>
        </div>
      ) : null}
      {outcome && step === "idle" ? <p className="ops-line" role="status">{RESET_WORDS[outcome]}</p> : null}
    </div>
  );
}
