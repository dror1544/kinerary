import { expect, it } from "vitest";
import dockerfile from "../../Dockerfile?raw";
import raw from "../../nginx.owner.conf?raw";
import organizer from "../../nginx.conf?raw";

// Comments explain the policy; only the directives are the policy.
const conf = raw.split("\n").filter((line: string) => !line.trim().startsWith("#")).join("\n");

function blocks(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of conf.split("\n")) {
    const start = /^ {2}location (.+?) \{$/.exec(line);
    if (start) { current = start[1]!; out.set(current, []); continue; }
    if (current && line === "  }") { current = null; continue; }
    if (current) out.get(current)!.push(line.trim());
  }
  return out;
}

it("the owner host serves only the owner page, the built assets and /v1/owner/; every other path is a 404", () => {
  const all = blocks();
  expect([...all.keys()].sort()).toEqual(["/", "/v1/owner/", "= /owner", `^~ /owner/`, `~* "^/assets/.*-[A-Za-z0-9_-]{8,}\\.(js|css|svg|woff2)$"`].sort());
  expect(all.get("/")).toEqual(["return 404;"]);
  // The two page locations serve the shell from their own location (a `try_files` fallback would take another location's headers).
  for (const name of ["= /owner", "^~ /owner/"]) expect(all.get(name)).toContain("rewrite ^ /index.html break;");
  // Assets: a file or nothing.
  expect(all.get(`~* "^/assets/.*-[A-Za-z0-9_-]{8,}\\.(js|css|svg|woff2)$"`)).toContain("try_files $uri =404;");
  // No organizer route, no sign-in, no mini app, no catch-all to the SPA.
  expect(conf).not.toMatch(/mini-app|sign-in|sign-up|\/trips|\/admin|try_files [^;]*\/index\.html/);
});

it("only /v1/owner/ is proxied, to the configured api, with the Host header kept", () => {
  const proxy = blocks().get("/v1/owner/")!;
  expect(proxy).toContain('set $control_plane_api "${CONTROL_PLANE_API_ORIGIN}";');
  expect(proxy).toContain("proxy_pass $control_plane_api;");
  expect(proxy).toContain("proxy_set_header Host $host;");
  expect(conf.match(/proxy_pass/g)?.length).toBe(1);
  expect(conf).not.toMatch(/proxy_pass\s+https?:\/\//);
  expect(conf).toContain("resolver ${NGINX_LOCAL_RESOLVERS}");
});

it("the owner block marks what it proxies with X-Kinerary-Owner-Vhost: 1, and the organizer block blanks any client-sent copy", () => {
  // The api serves /v1/owner/* only for Host = the owner host AND this header = 1. The organizer server must never forward a value the
  // client chose, or an api profile naming the owner origin would answer the owner API on the organizer site.
  expect(blocks().get("/v1/owner/")).toContain('proxy_set_header X-Kinerary-Owner-Vhost "1";');
  expect(conf.match(/X-Kinerary-Owner-Vhost/g)?.length).toBe(1);

  const organizerConf = organizer.split("\n").filter((line: string) => !line.trim().startsWith("#")).join("\n");
  const proxied: string[][] = [];
  let current: string[] | null = null;
  for (const line of organizerConf.split("\n")) {
    if (/^ {2}location .+ \{$/.test(line)) current = [];
    else if (current && line === "  }") { if (current.some((l) => l.startsWith("proxy_pass"))) proxied.push(current); current = null; }
    else if (current) current.push(line.trim());
  }
  expect(proxied.length).toBe(1);
  expect(proxied[0]).toContain('proxy_set_header X-Kinerary-Owner-Vhost "";');
  // Every `proxy_pass` in the organizer file sits in a location that blanks it (one location proxies; a second would need the same line).
  expect(organizerConf.match(/proxy_pass /g)?.length).toBe(proxied.length);
  expect(organizerConf.match(/X-Kinerary-Owner-Vhost/g)?.length).toBe(proxied.length);
});

it("the host is configuration: the server_name is the variable, and no host name is written anywhere in the file", () => {
  expect(conf).toContain("server_name ${OWNER_HOST};");
  expect(conf).not.toMatch(/ara-united|\.store\b|example\.|\.test\b/);
});

it("every location that adds a header restates the whole set, and the page's policy allows scripts only from this origin", () => {
  const server = conf.split("\n").filter((line) => /^ {2}add_header /.test(line)).map((line) => line.trim());
  expect(server.some((line) => line.includes("frame-ancestors 'none'"))).toBe(true);
  for (const [name, lines] of blocks()) {
    const adds = lines.filter((line) => line.startsWith("add_header "));
    if (adds.length === 0) continue;
    const text = adds.join("\n");
    expect(text, name).toContain("frame-ancestors 'none'");
    expect(text, name).toContain('add_header X-Frame-Options "DENY" always;');
    expect(text, name).toContain('add_header X-Content-Type-Options "nosniff" always;');
    expect(text, name).toContain('add_header Referrer-Policy "no-referrer" always;');
  }
  const page = blocks().get("= /owner")!.find((line) => line.startsWith("add_header Content-Security-Policy"))!;
  const directive = (name: string) => page.split(";").map((part) => part.replace(/^.*"/, "").trim()).find((part) => part.startsWith(`${name} `)) ?? "";
  expect(page).toContain("default-src 'none'");
  expect(directive("script-src")).toContain("script-src 'self'");
  expect(directive("connect-src")).toBe("connect-src 'self'");
  // Nothing from another site, no wildcard, no eval, no inline script.
  expect(page).not.toMatch(/https?:|\*|unsafe-eval/);
  expect(directive("script-src")).not.toContain("unsafe-inline");
});

it("the image renders this template too, substitutes OWNER_HOST, and defaults it to a host nobody uses; the organizer template is untouched by it", () => {
  expect(dockerfile).toContain("COPY web/nginx.owner.conf /etc/nginx/templates/owner.conf.template");
  expect(dockerfile).toMatch(/NGINX_ENVSUBST_FILTER='\^\(CONTROL_PLANE_API_ORIGIN\|NGINX_LOCAL_RESOLVERS\|OWNER_HOST\)\$'/);
  expect(dockerfile).toContain("OWNER_HOST=owner.invalid");
  expect(organizer).not.toContain("OWNER_HOST");
  expect(organizer).toContain("server_name _;");
});
