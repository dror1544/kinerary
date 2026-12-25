/**
 * An open-ended trip's config boots and is served (docs/specs/sprint-10/x-backpacker-open-end.md, OE1, AC-16a).
 *
 * The worker builds an open trip with `meta.openEnded: true`, a `meta.departure`, and NO `meta.returnDate` and NO
 * `meta.totalDays`. This boots the real site on exactly that shape and reads what the companion and the pages read:
 * `/api/config`, `/api/today` and the briefing. The fixture is a throwaway copy of tests/fixtures; no real trip is read.
 *
 * Its own file (not tests/living-journey.test.js) so the follow-on slice that changes the "over" rule merges clean.
 */
import { freePort } from './helpers/port-guard.js';
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { startTestServer, stopTestServer, api, loginAsAlice } from './helpers/server.js';

let token;
before(async () => {
  await startTestServer({ HOST: '127.0.0.1', PORT: await freePort() }, {
    configure(config) {
      config.meta = { ...config.meta };
      delete config.meta.returnDate;
      delete config.meta.totalDays;
      config.meta.openEnded = true;
    },
  });
  token = await loginAsAlice();
});
after(stopTestServer);

test('the site boots on an open config and serves /api/config with no return date and no total days', async () => {
  const res = await api('/api/config', { token });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.meta.departure, 'the departure is kept');
  assert.equal('returnDate' in body.meta, false);
  assert.equal('totalDays' in body.meta, false);
});

test('/api/today answers on an open config', async () => {
  const res = await api('/api/today', { token });
  assert.equal(res.status, 200);
  const today = await res.json();
  assert.ok(['pre_trip', 'active_day', 'flight_day', 'post_trip'].includes(today.phase), `phase: ${today.phase}`);
  assert.equal(typeof today.today, 'string');
});

test('the companion briefing answers on an open config', async () => {
  // What get_trip_briefing reads (server/trip-mcp/tools.js): the agent brief, with the service key as the companion has it.
  const res = await api('/api/agent/brief', { apiKey: 'test-hermes-key' });
  assert.equal(res.status, 200, await res.clone().text());
  const brief = await res.json();
  assert.equal(typeof brief, 'object');
});
