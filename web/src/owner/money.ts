// Dollars as the owner pages say them. Lives in its own file so the Cost page and its chart share one formatter.

/**
 * Dollars, or the word "unknown". A null cost is never shown as $0: nothing could be priced, which is not the same as free.
 * Two decimals always; an amount above nothing and under one cent is "<$0.01", never "$0.00" (that would read as free).
 */
export function money(cost: string | null): string {
  if (cost === null) return "unknown";
  // Formatted from the exact decimal string the API sends, never through a float: a total past 2^53 cents would otherwise read as a
  // different number. Rounded half up on the digits themselves.
  const match = /^(-?)(\d+)(?:\.(\d*))?$/.exec(cost);
  if (!match) return "unknown";
  const [, sign = "", whole = "0", fraction = ""] = match;
  const underACent = BigInt(whole) === 0n && fraction.slice(0, 2).replace(/0/g, "") === "" && /[1-9]/.test(fraction);
  if (sign === "" && underACent) return "<$0.01";
  const scaled = BigInt(whole + fraction.slice(0, 2).padEnd(2, "0")) + ((fraction[2] ?? "0") >= "5" ? 1n : 0n);
  const digits = scaled.toString().padStart(3, "0");
  const integer = digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign === "-" && scaled !== 0n ? "-" : ""}$${integer}.${digits.slice(-2)}`;
}
