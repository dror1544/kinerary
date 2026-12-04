/**
 * The owner bootstrap command, run as a real process: the password goes in on stdin and appears nowhere (argv, stdout, stderr, the
 * database, the audit row); the account it makes cannot sign in without enrolling; disable, enable and reset-2fa do what they say.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { confirmEnrolment, PhantomLockout, signIn, startEnrolment } from "../src/owner-auth.js";
import { totpCode } from "../src/owner-totp.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const url = testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const cli = fileURLToPath(new URL("../src/owner-cli.ts", import.meta.url));
const PASSWORD = "bootstrap-pass-phrase-7731";

function run(args: string[], stdin: string, env?: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", cli, ...args], { env: env ?? { ...process.env, CONTROL_PLANE_TEST_DATABASE_URL: url }, stdio: ["pipe", "pipe", "pipe"] });
    let out = ""; let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end(stdin);
  });
}

let enrolmentCode = "";

describe("owner-cli", { skip: url ? false : "no CONTROL_PLANE_TEST_DATABASE_URL" }, () => {
  let pool: pg.Pool;
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
  });
  after(async () => { await pool.end(); });

  test("create reads the password from stdin, prints and stores nothing secret, and the account must enrol before it can sign in", async () => {
    const made = await run(["create", "--username", "Dror"], `${PASSWORD}\n`);
    assert.equal(made.code, 0, made.err);
    assert.equal((made.out + made.err).includes(PASSWORD), false, "the password is not echoed");
    const printed = /enrolment code \(shown once, valid 24 hours\): ([A-Z2-9]{4}(?:-[A-Z2-9]{4}){4})/.exec(made.out)?.[1];
    assert.ok(printed, `create prints a one-time enrolment code: ${made.out}`);
    enrolmentCode = printed!;
    const row = (await pool.query("SELECT * FROM control_plane.owner_accounts WHERE username='dror'")).rows[0];
    assert.ok(row, "username is lower-cased");
    assert.equal(JSON.stringify(row).includes(PASSWORD), false);
    assert.match(row.password_hash, /^scrypt:/);
    assert.equal(row.totp_secret, null, "no authenticator seed yet: that is shown at the first sign-in");
    const auditText = JSON.stringify((await pool.query("SELECT * FROM control_plane.audit_events WHERE action = 'owner.created'")).rows);
    assert.equal(auditText.includes(PASSWORD), false);
    assert.equal(auditText.includes("dror\""), false);
    assert.match(auditText, /operator:cli/);

    const phantom = new PhantomLockout();
    const early = await signIn(pool, phantom, { username: "dror", password: PASSWORD, code: "000000" });
    assert.deepEqual([early.ok, (early as { error?: string }).error], [false, "INVALID_CREDENTIALS"], "no authenticator yet: refused like a wrong password");
    const wrong = await signIn(pool, phantom, { username: "dror", password: "not-the-password-0", code: "000000" });
    assert.equal((wrong as { error?: string }).error, "INVALID_CREDENTIALS");
  });

  test("a second create with the same name is refused; a short password or a bad name creates nothing", async () => {
    const again = await run(["create", "--username", "dror"], `${PASSWORD}\n`);
    assert.equal(again.code, 1);
    assert.match(again.err, /USERNAME_TAKEN/);
    const short = await run(["create", "--username", "second"], "short\n");
    assert.equal(short.code, 1);
    assert.match(short.err, /at least 12/);
    const badName = await run(["create", "--username", "No Spaces!"], `${PASSWORD}\n`);
    assert.equal(badName.code, 2);
    assert.equal((await pool.query("SELECT 1 FROM control_plane.owner_accounts")).rowCount, 1);
    // The password is never read from an argument: passing one is just an unknown flag, ignored.
    const viaArgv = await run(["create", "--username", "third", "--password", PASSWORD], "\n");
    assert.equal(viaArgv.code, 1, "an empty stdin is a too-short password, whatever was in argv");
    assert.equal((await pool.query("SELECT 1 FROM control_plane.owner_accounts WHERE username='third'")).rowCount, 0);
  });

  test("list shows state without hashes; disable and enable switch the account; reset-2fa forgets the authenticator and recovery codes", async () => {
    const phantom = new PhantomLockout();
    const refused = await startEnrolment(pool, phantom, { username: "dror", password: PASSWORD }, "Test");
    assert.equal((refused as { error?: string }).error, "INVALID_CREDENTIALS", "the password alone does not start enrolment");
    const start = await startEnrolment(pool, phantom, { username: "dror", password: PASSWORD, enrolmentToken: enrolmentCode }, "Test");
    assert.ok(start.ok);
    const confirmed = await confirmEnrolment(pool, phantom, { username: "dror", password: PASSWORD, enrolmentToken: enrolmentCode, code: totpCode((start as { secret: string }).secret, Date.now()) });
    assert.ok(confirmed.ok);
    const listed = await run(["list"], "");
    assert.match(listed.out, /dror  authenticator set/);
    assert.doesNotMatch(listed.out + listed.err, /scrypt|[A-Z2-7]{32}/);

    assert.equal((await run(["disable", "--username", "dror"], "")).code, 0);
    assert.match((await run(["list"], "")).out, /DISABLED/);
    assert.equal((await run(["enable", "--username", "dror"], "")).code, 0);
    assert.doesNotMatch((await run(["list"], "")).out, /DISABLED/);

    assert.equal((await pool.query("SELECT 1 FROM control_plane.owner_recovery_codes")).rowCount, 10);
    const ownerId = (await pool.query("SELECT id FROM control_plane.owner_accounts WHERE username='dror'")).rows[0].id as string;
    await pool.query("INSERT INTO control_plane.owner_api_keys(id,owner_id,name,scope,key_digest,key_prefix) VALUES ($1,$2,'k','act',$3,'kok_abcdef')", [`okey_${"1".repeat(32)}`, ownerId, `sha256:${"c".repeat(64)}`]);
    await pool.query("INSERT INTO control_plane.owner_sessions(id,owner_id,token_digest,csrf_digest,expires_at) VALUES ($1,$2,$3,$3,now() + interval '1 hour')", [`osess_${"2".repeat(32)}`, ownerId, `sha256:${"d".repeat(64)}`]);
    const reset = await run(["reset-2fa", "--username", "dror"], "");
    assert.equal(reset.code, 0, reset.err);
    const reissued = /enrolment code \(shown once, valid 24 hours\): ([A-Z2-9]{4}(?:-[A-Z2-9]{4}){4})/.exec(reset.out)?.[1];
    assert.ok(reissued && reissued !== enrolmentCode, "reset-2fa prints a new one-time code");
    assert.equal((await pool.query("SELECT 1 FROM control_plane.owner_api_keys WHERE owner_id = $1 AND revoked_at IS NULL", [ownerId])).rowCount, 0, "every API key is revoked");
    assert.equal((await pool.query("SELECT 1 FROM control_plane.owner_sessions WHERE owner_id = $1 AND revoked_at IS NULL", [ownerId])).rowCount, 0, "every session is ended");
    const again = await startEnrolment(pool, new PhantomLockout(), { username: "dror", password: PASSWORD, enrolmentToken: enrolmentCode }, "Test");
    assert.equal((again as { error?: string }).error, "INVALID_CREDENTIALS", "the old code no longer works");
    assert.equal((await startEnrolment(pool, new PhantomLockout(), { username: "dror", password: PASSWORD, enrolmentToken: reissued }, "Test")).ok, true);
    assert.equal((await pool.query("SELECT 1 FROM control_plane.owner_recovery_codes")).rowCount, 0);
    assert.match((await run(["list"], "")).out, /not enrolled yet/);
    assert.equal((await run(["reset-2fa", "--username", "nobody"], "")).code, 1);
    await pool.query("UPDATE control_plane.owner_accounts SET failed_attempts = 5, locked_until = now() + interval '10 minutes' WHERE username = 'dror'");
    assert.equal((await run(["unlock", "--username", "dror"], "")).code, 0);
    assert.deepEqual((await pool.query("SELECT failed_attempts, locked_until FROM control_plane.owner_accounts WHERE username = 'dror'")).rows[0], { failed_attempts: 0, locked_until: null });
    assert.equal((await run(["unlock", "--username", "nobody"], "")).code, 1);
    const actions = (await pool.query<{ action: string }>("SELECT action FROM control_plane.audit_events WHERE actor_ref = 'operator:cli'")).rows.map((r) => r.action);
    for (const wanted of ["owner.created", "owner.disabled", "owner.enabled", "owner.second_factor_reset", "owner.unlocked"]) assert.ok(actions.includes(wanted), wanted);
  });

  /** An enrolled-looking account is not needed: a live session row and a live key row are what disable and set-password must end. */
  async function seedCredentials(username: string, tag: string): Promise<string> {
    const ownerId = (await pool.query("SELECT id FROM control_plane.owner_accounts WHERE username = $1", [username])).rows[0].id as string;
    await pool.query("INSERT INTO control_plane.owner_api_keys(id,owner_id,name,scope,key_digest,key_prefix) VALUES ($1,$2,'k','act',$3,'kok_abcdef')", [`okey_${tag.repeat(32)}`, ownerId, `sha256:${tag.repeat(64)}`]);
    await pool.query("INSERT INTO control_plane.owner_sessions(id,owner_id,token_digest,csrf_digest,expires_at) VALUES ($1,$2,$3,$3,now() + interval '1 hour')", [`osess_${tag.repeat(32)}`, ownerId, `sha256:${tag.repeat(64)}`]);
    return ownerId;
  }
  const liveCount = async (table: string, ownerId: string) =>
    (await pool.query(`SELECT 1 FROM control_plane.${table} WHERE owner_id = $1 AND revoked_at IS NULL`, [ownerId])).rowCount;

  test("disable revokes every session and key for good: enable does not bring them back", async () => {
    // Boundary review finding 1: disable only set disabled_at, so enable revived every old credential.
    assert.equal((await run(["create", "--username", "dora"], `${PASSWORD}\n`)).code, 0);
    const ownerId = await seedCredentials("dora", "a");
    assert.deepEqual([await liveCount("owner_sessions", ownerId), await liveCount("owner_api_keys", ownerId)], [1, 1]);
    const off = await run(["disable", "--username", "dora"], "");
    assert.equal(off.code, 0, off.err);
    assert.deepEqual([await liveCount("owner_sessions", ownerId), await liveCount("owner_api_keys", ownerId)], [0, 0], "revoked in the tables");
    assert.equal((await run(["enable", "--username", "dora"], "")).code, 0);
    assert.deepEqual([await liveCount("owner_sessions", ownerId), await liveCount("owner_api_keys", ownerId)], [0, 0], "still revoked after enable");
    assert.doesNotMatch((await run(["list"], "")).out.split("\n").find((line) => line.startsWith("dora")) ?? "", /DISABLED/, "and the account itself is enabled");
  });

  test("set-password reads the new password from stdin only, ends sessions and keys, is audited, and leaves no secret in argv, output, the audit row or the database", async () => {
    const OLD = "the-old-pass-phrase-0001";
    const NEW = "brand-new-pass-phrase-0002";
    const made = await run(["create", "--username", "erin"], `${OLD}\n`);
    const code = /enrolment code \(shown once, valid 24 hours\): ([A-Z2-9]{4}(?:-[A-Z2-9]{4}){4})/.exec(made.out)![1]!;
    const ownerId = await seedCredentials("erin", "9");
    const before = (await pool.query("SELECT password_hash FROM control_plane.owner_accounts WHERE username='erin'")).rows[0].password_hash as string;

    const set = await run(["set-password", "--username", "erin", "--password", "from-argv-must-be-ignored"], `${NEW}\n`);
    assert.equal(set.code, 0, set.err);
    for (const secret of [OLD, NEW, "from-argv-must-be-ignored", before]) assert.equal((set.out + set.err).includes(secret), false, "nothing secret on stdout or stderr");
    assert.match(set.out, /password changed/i);

    const row = (await pool.query("SELECT * FROM control_plane.owner_accounts WHERE username='erin'")).rows[0];
    assert.match(row.password_hash, /^scrypt:/);
    assert.notEqual(row.password_hash, before);
    assert.equal(JSON.stringify(row).includes(NEW), false);
    assert.deepEqual([await liveCount("owner_sessions", ownerId), await liveCount("owner_api_keys", ownerId)], [0, 0], "sessions and keys end");
    const audit = await pool.query("SELECT * FROM control_plane.audit_events WHERE action = 'owner.password_set'");
    assert.equal(audit.rowCount, 1);
    assert.equal(audit.rows[0].actor_ref, "operator:cli");
    assert.equal(audit.rows[0].target_ref, ownerId);
    const auditText = JSON.stringify(audit.rows);
    for (const secret of [OLD, NEW, "from-argv-must-be-ignored", row.password_hash]) assert.equal(auditText.includes(secret), false);

    // The old password no longer opens enrolment; the new one does (the same password check every sign-in route uses).
    const stale = await startEnrolment(pool, new PhantomLockout(), { username: "erin", password: OLD, enrolmentToken: code }, "Test");
    assert.equal((stale as { error?: string }).error, "INVALID_CREDENTIALS");
    assert.equal((await startEnrolment(pool, new PhantomLockout(), { username: "erin", password: NEW, enrolmentToken: code }, "Test")).ok, true);
  });

  test("set-password refuses a short or empty password, an argv-only password and an unknown account, and changes nothing", async () => {
    const hash = async () => (await pool.query("SELECT password_hash FROM control_plane.owner_accounts WHERE username='dora'")).rows[0].password_hash as string;
    const before = await hash();
    const ownerId = await seedCredentials("dora", "e");
    for (const stdin of ["short\n", "\n", ""]) {
      const refused = await run(["set-password", "--username", "dora"], stdin);
      assert.equal(refused.code, 1, JSON.stringify(stdin));
      assert.match(refused.err, /at least 12 characters/);
    }
    const viaArgv = await run(["set-password", "--username", "dora", "--password", "an-argv-password-that-is-long"], "\n");
    assert.equal(viaArgv.code, 1, "an empty stdin is a too-short password, whatever was in argv");
    assert.equal((await run(["set-password", "--username", "nobody-here"], `${PASSWORD}\n`)).code, 1);
    assert.equal((await run(["set-password"], `${PASSWORD}\n`)).code, 2, "--username is required");
    assert.equal(await hash(), before, "the password is unchanged");
    assert.equal(await liveCount("owner_sessions", ownerId), 1, "and so are the sessions");
  });

  test("inside the api container there is no database variable, only the profile and the mounted secret: the command finds the database through the profile", async () => {
    const dir = await mkdtemp(join(tmpdir(), "owner-cli-"));
    await writeFile(join(dir, "database_url"), `${url}\n`);
    await writeFile(join(dir, "architecture.json"), JSON.stringify({
      version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
      worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
      database: { connection_secret_ref: `file://${join(dir, "database_url")}` },
      adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" }, test_resources: { enabled: false },
    }));
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", CONTROL_PLANE_ARCHITECTURE_PROFILE: join(dir, "architecture.json") };
    const made = await run(["create", "--username", "viaprofile"], `${PASSWORD}\n`, env);
    assert.equal(made.code, 0, made.err);
    assert.match((await run(["list"], "", env)).out, /viaprofile/);
    const nowhere = await run(["list"], "", { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" });
    assert.equal(nowhere.code, 1);
    assert.match(nowhere.err, /no database url/);
  });

  test("with no command, or an unknown one, it prints the usage and exits 2", async () => {
    assert.equal((await run([], "")).code, 2);
    assert.equal((await run(["delete"], "")).code, 2);
  });
});
