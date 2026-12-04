/** TOTP for the owner sign-in: the RFC 6238 test vectors, the window, and the base32 round trip. No database. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { base32Decode, base32Encode, generateTotpSecret, hotp, matchTotp, otpauthUri, totpCode, totpStep } from "../src/owner-totp.js";

const RFC_SECRET = Buffer.from("12345678901234567890", "ascii");

test("RFC 6238 appendix B vectors (SHA-1, 8 digits) and their 6-digit truncations", () => {
  const vectors: Array<[number, string]> = [
    [59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"],
    [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"],
  ];
  for (const [seconds, expected] of vectors) {
    assert.equal(hotp(RFC_SECRET, Math.floor(seconds / 30), 8), expected, `T=${seconds}`);
    assert.equal(hotp(RFC_SECRET, Math.floor(seconds / 30)), expected.slice(-6), `6 digits at T=${seconds}`);
  }
});

test("base32 round trips and a generated secret is 32 characters of A-Z2-7", () => {
  assert.equal(base32Encode(RFC_SECRET), "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.deepEqual(base32Decode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"), RFC_SECRET);
  const secret = generateTotpSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.notEqual(secret, generateTotpSecret());
  assert.throws(() => base32Decode("not base32!"));
});

test("a code is accepted one step either side and refused two steps away; the matched step is reported", () => {
  const secret = base32Encode(RFC_SECRET);
  const now = 1_700_000_000_000;
  const step = totpStep(now);
  assert.equal(matchTotp(secret, totpCode(secret, now), now), step);
  assert.equal(matchTotp(secret, hotp(RFC_SECRET, step - 1), now), step - 1);
  assert.equal(matchTotp(secret, hotp(RFC_SECRET, step + 1), now), step + 1);
  assert.equal(matchTotp(secret, hotp(RFC_SECRET, step - 2), now), null);
  assert.equal(matchTotp(secret, hotp(RFC_SECRET, step + 2), now), null);
});

test("anything that is not exactly six digits is refused before any comparison", () => {
  const secret = base32Encode(RFC_SECRET);
  const now = 1_700_000_000_000;
  for (const bad of ["", "12345", "1234567", "12345a", " 123456", "١٢٣٤٥٦"]) assert.equal(matchTotp(secret, bad, now), null, JSON.stringify(bad));
});

test("the provisioning URI carries the secret, the issuer and the RFC defaults, with the labels escaped", () => {
  const uri = otpauthUri("JBSWY3DPEHPK3PXP", "owner one", "Kinerary owner");
  assert.equal(uri, "otpauth://totp/Kinerary%20owner:owner%20one?secret=JBSWY3DPEHPK3PXP&issuer=Kinerary%20owner&algorithm=SHA1&digits=6&period=30");
});
