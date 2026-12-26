// Dollars as the owner pages say them. Lives in its own file so the Cost page and its chart share one formatter.

/** Dollars, or the word "unknown". A null cost is never shown as $0: nothing could be priced, which is not the same as free. */
export function money(cost: string | null): string {
  if (cost === null) return "unknown";
  // Formatted from the exact decimal string the API sends, never through a float: a total past 2^53 cents would otherwise read as a
  // different number. Two decimals (four under a dollar), rounded half up on the digits themselves.
  const match = /^(-?)(\d+)(?:\.(\d*))?$/.exec(cost);
  if (!match) return "unknown";
  const [, sign = "", whole = "0", fraction = ""] = match;
  const places = BigInt(whole) === 0n ? 4 : 2;
  const scaled = BigInt(whole + fraction.slice(0, places).padEnd(places, "0")) + ((fraction[places] ?? "0") >= "5" ? 1n : 0n);
  if (scaled === 0n && /[1-9]/.test(whole + fraction)) return "<$0.0001";
  const digits = scaled.toString().padStart(places + 1, "0");
  const integer = digits.slice(0, -places).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  // Under a dollar the trailing zeros of the four places go, but never below two: $0.016, $0.50.
  const decimals = digits.slice(-places).replace(/0+$/, "").padEnd(2, "0");
  return `${sign === "-" && scaled !== 0n ? "-" : ""}$${integer}.${decimals}`;
}
