/**
 * mcp-get-photos.test.js — the companion's get_photos (mcp/mcp.js) answers short and takes filters
 * (trip memory S1, docs/specs/sprint-10/x-trip-memory.md).
 *
 * On 2026-12-04 the album list was about 60 KB a call. Now the tool asks the site for the slim shape (`fields=slim`) and passes its five
 * filters on. Against the REAL trip site with the agent key, so the whole path (tool -> request -> site -> rows) is what is proved.
 * The date and place semantics are pinned on the site's own route (trip-chat-attachments.test.js); here: the shape, the parameters
 * reach the site, and a value the site refuses is a tool error, not an unfiltered album.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, stopTestServer } from './helpers/server.js';
import { startTestMcp, stopTestMcp, mcpCallTool, mcpListTools } from './helpers/mcp.js';
import { freePort } from './helpers/port-guard.js';

const PIXEL = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
const SLIM_KEYS = ['caption', 'id', 'phase', 'place', 'taken_at', 'uploaded_at', 'url', 'username'];
const json = (result) => { assert.notEqual(result.isError, true, `expected success: ${result.content?.[0]?.text}`); return JSON.parse(result.content[0].text); };

describe('get_photos: the short answer and its filters, against the real site', () => {
  let dir;
  let n = 0;
  const add = async (args) => {
    n += 1;
    const file = join(dir, `p${n}.jpg`);
    writeFileSync(file, Buffer.concat([PIXEL, Buffer.from(`photo-${n}`)])); // distinct bytes: the same image is one photo
    return json(await mcpCallTool('add_photo', { filePath: file, ...args })).photo;
  };
  before(async () => {
    const sitePort = await freePort();
    await startTestServer({ HOST: '127.0.0.1', PORT: String(sitePort) }, { features: { chat_photos_to_album: true } });
    await startTestMcp({ API_BASE_URL: `http://127.0.0.1:${sitePort}`, TRIP_API_KEY: 'test-hermes-key', MCP_PORT: String(await freePort()) });
    dir = mkdtempSync(join(tmpdir(), 'get-photos-mcp-'));
  });
  after(() => { stopTestMcp(); stopTestServer(); rmSync(dir, { recursive: true, force: true }); });

  test('the tool offers the five filters', async () => {
    const tools = await mcpListTools();
    assert.deepEqual(Object.keys(tools.get_photos.inputSchema.properties).sort(), ['caption_contains', 'date', 'phase', 'place', 'uploader']);
  });

  test('no filter: every photo, eight fields each, and not one more', async () => {
    const village = await add({ phase: 'ny', caption: 'The village at dawn', source: 'chat', uploaded_for: 'bob' });
    await add({ phase: 'colorado', caption: 'Winstub dinner', source: 'chat', uploaded_for: 'eve' });
    const all = json(await mcpCallTool('get_photos', {}));
    assert.equal(all.length, 2);
    for (const p of all) assert.deepEqual(Object.keys(p).sort(), SLIM_KEYS);
    const one = all.find((p) => p.id === village.id);
    assert.equal(one.caption, 'The village at dawn');
    assert.equal(one.username, 'bob');
    assert.equal(one.phase, 'ny');
    assert.match(one.url, /^\/api\/photos\/file\//);
    assert.ok(JSON.stringify(all).length < 1200, `two photos are two short rows (${JSON.stringify(all).length} bytes)`);
  });

  test('phase, uploader, caption_contains, place and date reach the site and narrow the answer', async () => {
    const captions = async (args) => json(await mcpCallTool('get_photos', args)).map((p) => p.caption).sort();
    assert.deepEqual(await captions({ phase: 'ny' }), ['The village at dawn']);
    assert.deepEqual(await captions({ uploader: 'EVE' }), ['Winstub dinner']);
    assert.deepEqual(await captions({ caption_contains: 'VILLAGE' }), ['The village at dawn']);
    assert.deepEqual(await captions({ phase: 'ny', uploader: 'eve' }), []);
    assert.deepEqual(await captions({ place: 'Colmar' }), [], 'neither photo carries a place');
    assert.deepEqual(await captions({ date: '1999-01-01' }), [], 'the date reaches the site: no photo is from then');
  });

  test('a filter the site refuses is a tool error, never the whole album', async () => {
    const words = await mcpCallTool('get_photos', { date: 'yesterday' });
    assert.equal(words.isError, true, 'the tool\'s own schema refuses a date that is not YYYY-MM-DD');
    const notADay = await mcpCallTool('get_photos', { date: '2026-13-45' });
    assert.equal(notADay.isError, true, 'the right shape but no such day: the site refuses it');
    assert.match(notADay.content[0].text, /400/);
  });
});
