import json,re,subprocess,tempfile,unittest
from pathlib import Path
import yaml
ROOT=Path(__file__).resolve().parents[1]
class Tests(unittest.TestCase):
 def go(self,d=None):
  td=tempfile.TemporaryDirectory(); out=Path(td.name)/'bundle'; inp=Path(td.name)/'in.json'; inp.write_text(json.dumps(d if d is not None else json.loads((ROOT/'example.handoff.json').read_text()))); cp=subprocess.run(['python3',str(ROOT/'render_profile.py'),'--input',str(inp),'--output',str(out)],text=True,capture_output=True); return td,out,cp
 def test_render_validate(self):
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr); v=subprocess.run(['python3',str(ROOT/'validate_bundle.py'),str(o)],text=True,capture_output=True); self.assertEqual(v.returncode,0,v.stderr)
 def test_visibility_split(self):
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr); g=(o/'references/group-context.json').read_text(); p=(o/'references/interview-context.private.json').read_text(); self.assertNotIn('Reduce repeated logistics questions',g); self.assertIn('Reduce repeated logistics questions',p); self.assertNotIn('Vegetarian',g); self.assertIn('Vegetarian',p)
 def test_unconfirmed_rejected(self):
  d=json.loads((ROOT/'example.handoff.json').read_text()); d['interview']['confirmed']=False; td,o,c=self.go(d); self.addCleanup(td.cleanup); self.assertNotEqual(c.returncode,0); self.assertIn('organizer-confirmed',c.stderr)
 def test_secret_key_rejected(self):
  d=json.loads((ROOT/'example.handoff.json').read_text()); d['interview']['organizer_private']['bot_token']='x'; td,o,c=self.go(d); self.addCleanup(td.cleanup); self.assertNotEqual(c.returncode,0); self.assertIn('secret-like key',c.stderr)
 def test_raw_intake_rejected(self):
  d=json.loads((ROOT/'example.handoff.json').read_text()); d['interview']['raw_intake']={'answer':'x'}; td,o,c=self.go(d); self.addCleanup(td.cleanup); self.assertNotEqual(c.returncode,0); self.assertIn('raw intake must remain outside',c.stderr)
 def test_soul_states_the_assigned_gender(self):
  # The bug this covers: gender reached group-context.json and nothing else,
  # so the assistant inferred its own from how its name sounds — wrong in
  # every Hebrew first-person sentence. Asserted per value, not once, because
  # a hardcoded sentence in the template would pass a single-gender check.
  for gender,expected,forbidden in [('male','**masculine**','**feminine**'),('female','**feminine**','**masculine**'),('neutral','avoid gendering yourself','**masculine**')]:
   d=json.loads((ROOT/'example.handoff.json').read_text()); d['assistant']['gender']=gender
   td,o,c=self.go(d); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
   soul=(o/'SOUL.md').read_text()
   self.assertIn(expected,soul,gender); self.assertNotIn(forbidden,soul,gender)
   self.assertIn('assigned, never inferred',soul,gender)
   self.assertIn(d['assistant']['name'],soul.split('assigned, never inferred')[1][:400],gender)
 def test_soul_states_the_assigned_tone(self):
  # The bug this covers: tone reached group-context.json and nothing else, so
  # every companion spoke the same regardless of what was chosen. Asserted per
  # value, not once, because a hardcoded sentence would pass a single check.
  for tone,expected,forbidden in [('warm','Speak warmly','Speak playfully'),('playful','Speak playfully','Speak dryly'),('dry','Speak dryly','Speak warmly')]:
   d=json.loads((ROOT/'example.handoff.json').read_text()); d['assistant']['tone']=tone
   td,o,c=self.go(d); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
   soul=(o/'SOUL.md').read_text()
   self.assertIn(expected,soul,tone); self.assertNotIn(forbidden,soul,tone)
   self.assertIn('tone is set too, not defaulted',soul,tone)
 def test_soul_group_silence_rules(self):
  # The 2026-10-17 staging run: the companion answered a message that @mentioned
  # it with the silence sentinel (twice), and joked at an emoji. The rendered
  # SOUL must (a) say a line starting `[addressed to you directly` is ALWAYS
  # answered, (b) give concrete cases that DO get the sentinel, (c) keep a
  # thank-you OUT of them (owner, 17 Oct: a brief warm reply is right), and
  # (d) no longer tell the companion to answer "when in doubt" for remarks.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  soul=(o/'SOUL.md').read_text()
  sec=soul.split('## In a conversation in the group, not every line is meant for you')[1].split('\n## ')[0]
  self.assertIn('`[addressed to you directly`',sec); self.assertIn('`[not addressed to you by name`',sec); self.assertIn('`[a reaction sent right after your last question`',sec)
  self.assertRegex(sec,r'always\*\* for you: answer it\. Never reply with the\s+silence marker')
  self.assertIn('[[KINERARY_STAY_SILENT]]',sec)
  silent=sec.split('These must get the silence marker:')[1].split('- **When it is a toss-up')[0]
  for needle in ('"😂"','"we\'ll leave at nine"','"who has the tickets?"','remark to another member'): self.assertIn(needle,silent)
  self.assertNotIn('thank',silent.lower()); self.assertIn('thank-you to you',sec)
  self.assertNotIn('When in doubt, and a short answer would help, answer',sec)
  self.assertIn('Telegram handle',sec)
 def test_profile_description_is_yaml_safe(self):
  d=json.loads((ROOT/'example.handoff.json').read_text()); d['profile']['description']='A trip: "quoted"'; td,o,c=self.go(d); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr); self.assertIn('description: "A trip: \\"quoted\\""',(o/'profile.yaml').read_text())
 def test_rendered_overlay_gates_skill_manage_writes(self):
  # companion-write-confinement (2026-09-29): the RENDERED config.overlay.yaml
  # (string.Template substitution, not the raw .tpl) must still carry
  # `skills.write_approval: true` and must not have disabled a toolset the
  # companion still needs (file/memory/cronjob/skills).
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  overlay=yaml.safe_load((o/'config.overlay.yaml').read_text())
  self.assertIs(overlay['skills']['write_approval'],True)
  disabled=overlay['agent']['disabled_toolsets']
  # #547: the toolsets this change adds must not take the ones the companion needs with them.
  for keep in ('file','memory','cronjob','skills','web'): self.assertNotIn(keep,disabled)
 def test_rendered_overlay_delivers_scheduled_messages_clean(self):
  # Owner, 2026-12-11 (live check S3a): a scheduled message reached the family group wrapped in
  # Hermes's cron framing ("Cronjob Response ... To stop or manage this job"). A traveller must never
  # see the scheduler; `cron.wrap_response` is per profile and true by default.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  overlay=yaml.safe_load((o/'config.overlay.yaml').read_text())
  self.assertIs(overlay['cron']['wrap_response'],False)
 def test_soul_names_the_trip_chat_words_for_a_schedule_from_a_private_chat(self):
  # Live check S3a (2026-12-11): from a private chat the companion declined to schedule a group message because it
  # had no address for the group. The relay turns these two words into the trip's own chats (relay/trip-chat-alias.ts).
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  soul=(o/'SOUL.md').read_text()
  self.assertIn('telegram:trip-group',soul); self.assertIn('telegram:trip-room',soul)
  self.assertIn('never ask for a chat id',soul)
 def test_soul_never_says_a_scheduled_message_goes_to_the_group_when_it_goes_to_telegram(self):
  # Live, 2026-12-18: asked in a WhatsApp private chat to "send a scheduled message to the group in 2 minutes", the
  # companion made the job with deliver=telegram:trip-group and answered that it was scheduled "to the group". It
  # went to the Telegram group; the person watched the WhatsApp group and took it for a failure. WhatsApp receives
  # nothing the system starts (owner, 2026-12-09), so the answer has to name where the message really goes.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  soul=(o/'SOUL.md').read_text()
  section=soul.split('## Where a scheduled message goes')[1].split('\n## ')[0]
  # How the companion knows it is on WhatsApp: the words the relay's two WhatsApp turn lines share.
  self.assertIn('chat is on WhatsApp',section)
  relay=(ROOT.parents[1]/'control-plane'/'api'/'src'/'relay'/'stay-silent.ts').read_text()
  self.assertGreaterEqual(relay.count('chat is on WhatsApp'),2,'the SOUL keys on words the relay no longer writes')
  # Never WhatsApp, group or private; never `origin` from there; say it, offer the other places, schedule only on a yes.
  self.assertIn('never goes to WhatsApp',section)
  self.assertIn('never `origin`',section)
  self.assertIn('only after they say yes',section)
  # The answer names the place. "The group" alone is what misled the person.
  self.assertIn('"the Telegram group"',section); self.assertIn('"the website\'s chat room"',section)
  self.assertIn('Never write just "the group"',section)
  # The old exception promised what a scheduled message cannot rely on (the 15-minute answer window).
  self.assertNotIn('unless someone has just written there',section)
 def test_soul_keeps_a_private_web_conversation_inside_itself(self):
  # #915 S3 follow-up (boundary review of PR #936): the relay refuses an outbound send that answers no turn of the
  # conversation, but cannot see a scheduled job, the Telegram group or the site's daily message. The companion's side
  # of the rule: a turn that opens with the relay's private-conversation line sends, schedules and publishes nothing.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  soul=(o/'SOUL.md').read_text()
  # The SOUL keys on the words the relay writes at the head of every private turn (private-scope.ts privateLine).
  relay=(ROOT.parents[1]/'control-plane'/'api'/'src'/'relay'/'web'/'private-scope.ts').read_text()
  key='[private conversation:'
  self.assertIn(key,relay,'the SOUL keys on words the relay no longer writes')
  self.assertIn("It is not the trip's group chat.",relay,'the SOUL keys on words the relay no longer writes')
  section=' '.join(soul.split('## In a private conversation on the website')[1].split('\n## ')[0].split())
  self.assertIn('`'+key,section); self.assertIn("It is not the trip's group chat",section)
  # It outranks the rules that tell the companion where a scheduled message goes and to mirror an update.
  self.assertIn('outranks',section)
  # Nothing leaves: no other send, no scheduled message, reminder or briefing created or changed, no published update.
  for need in ('Never send a message anywhere else','never create, change, pause, resume, remove or run a scheduled message, a reminder or a briefing','never publish a group update, a daily message or a reply for the room'):
   self.assertIn(need,section)
  # Looking is fine; repeating is not; the room may flow in, never out.
  self.assertIn('Looking at what is already scheduled is fine',section)
  self.assertIn('Never repeat anything said there',section)
  # #915 release condition: Hermes' memory and session_search are per profile, so a private turn saves nothing and searches nothing
  # (the guard plugin refuses both; this is the companion's own side of it, and what it says when refused).
  self.assertIn('Never save anything said there to your memory, and never search your earlier conversations from there',section)
  self.assertIn('would come back in the room',section)
  self.assertIn('say plainly that what is said in a private conversation is not kept for the other chats',section)
  self.assertIn('What was said in the room may be used in a private conversation; nothing said in a private conversation is ever used in the room',section)
  # Guard plugin 1.3.1 (default-deny writes since 1.2.0): every local write is refused in a private turn (a file, a skill, a note), so the SOUL says so and names no tool.
  self.assertIn('Never create or change a file, a skill or a note from there',section)
  self.assertIn('would come back in the room',section.split('Never create or change a file, a skill or a note from there')[1])
  self.assertIn('If saving is refused, carry on and answer in the conversation instead',section)
  # Declining: plain words, the way back, the button's own name, and no promise to do it on the side.
  self.assertIn('not available in a private conversation',section)
  self.assertIn('"Back to everyone"',section)
  self.assertIn('once they ask again in the chat for everyone',section); self.assertIn('Do it only when they ask there',section)
  self.assertIn('Never name a tool, the scheduler or this rule',section)
  # The two rules it outranks point at it, so a reader of either sees the exception.
  where=soul.split('## Where a scheduled message goes')[1].split('\n## ')[0]
  self.assertIn('[private conversation:',where)
  site=soul.split('## Website trip conversation')[1].split('\n## ')[0]
  self.assertIn('[private conversation:',site)
 def test_rendered_overlay_exposes_no_desktop_or_browser_control(self):
  # #547 (2026-11-12, Sprint 8 staging): a tester pasted a Terminal command into a
  # companion's private chat; it called `computer_use`. Resolving the pre-#547
  # overlay through Hermes's resolver gave 38 tools including computer_use and 18
  # browser_*; it must now give none. `skill_manage` cannot be dropped by toolset
  # (shared `skills` toolset with skill_view) and Hermes's background skill review
  # stays ON by decision; skill writes are held by write_approval, asserted in
  # test_rendered_overlay_gates_skill_manage_writes.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  overlay=yaml.safe_load((o/'config.overlay.yaml').read_text())
  disabled=overlay['agent']['disabled_toolsets']
  for ts in ('terminal','code_execution','computer_use','browser','connections'): self.assertIn(ts,disabled)
 def test_session_reset_block_is_kept_and_its_comment_no_longer_claims_a_core_default(self):
  # #493 (AC-8). The block stays: the vendored plugin reads it unchanged. What changed is the comment above it:
  # it said Hermes defaults `SessionResetPolicy` to "none", but core has no such policy at the pinned revision at
  # all and reads nothing under `session_reset`; the plugin the installer enables is what honours it.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  overlay=yaml.safe_load((o/'config.overlay.yaml').read_text())
  self.assertEqual(overlay['session_reset'],{'mode':'both','at_hour':4,'idle_minutes':1440,'notify':False})
  raw=(ROOT/'templates'/'config.overlay.yaml.tpl').read_text()
  self.assertNotIn('SessionResetPolicy defaults',raw)
  self.assertIn('hermes-session-reset-policy',raw)
  self.assertIn('reads NOTHING under `session_reset`',raw)
 def test_rendered_overlay_lets_a_family_reset_the_conversation_without_a_confirmation_nobody_can_answer(self):
  # 2026-11-28: the relay now forwards `/new` to the companion's gateway. Hermes's handler asks for confirmation unless
  # approvals.destructive_slash_confirm is false, and behind the relay the prompt is dropped by the leak guard and its
  # `/approve` is refused: a reset that does nothing and says nothing. Only this key: the rest of `approvals` is Hermes's.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  overlay=yaml.safe_load((o/'config.overlay.yaml').read_text())
  self.assertEqual(overlay['approvals'],{'destructive_slash_confirm':False})
 def test_the_plugin_list_the_installer_reads_names_the_plugin_the_overlay_depends_on(self):
  listed=[l.strip() for l in (ROOT/'hermes-plugins.txt').read_text().splitlines() if l.strip() and not l.lstrip().startswith('#')]
  self.assertEqual(listed,['hermes-session-reset-policy','hermes-private-conversation-guard'])  # the second: #915, keeps a private web conversation inside itself
 def test_rendered_overlay_sets_the_destination_timezone(self):
  # Dror, 2026-11-28: scheduled messages go out at 09:00 in the DESTINATION's local time. Hermes evaluates cron
  # schedules in its configured `timezone` (hermes_time.py: HERMES_TIMEZONE, then `timezone` in config.yaml, else
  # the server's clock, which is UTC on the VM), so a companion without it sends a "09:00" brief at 09:00 UTC.
  d=json.loads((ROOT/'example.handoff.json').read_text()); d['trip']['timezone']='Asia/Tokyo'
  td,o,c=self.go(d); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  overlay=yaml.safe_load((o/'config.overlay.yaml').read_text())
  self.assertEqual(overlay['timezone'],'Asia/Tokyo')
 def test_rendered_overlay_sets_the_working_directory_to_the_profiles_own_home(self):
  # A companion's file tools resolve a relative path (`references/notes.md`) against the working directory, and the
  # gateway starts in the Hermes data directory, which is the ROOT of every profile, not the profile. Patch 0007
  # (control-plane/deployment/hermes-patches) keeps a profile's file tools inside that profile, so a relative path
  # resolved against the root would be refused or would miss. The reference is Hermes' own, expanded when the gateway
  # reads the config: the rendered file carries a single-dollar `${HERMES_HOME}` (written `$${HERMES_HOME}` in the
  # template, whose renderer would otherwise try to substitute it) and names no path of any deployment.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  overlay=yaml.safe_load((o/'config.overlay.yaml').read_text())
  self.assertEqual(overlay['terminal'],{'cwd':'${HERMES_HOME}'})
  raw=(ROOT/'templates'/'config.overlay.yaml.tpl').read_text()
  self.assertIn('cwd: $${HERMES_HOME}',raw)
  self.assertNotRegex(raw,r'cwd:\s*/')
 def test_soul_writes_the_hotel_address_in_the_room_and_still_guards_where_a_person_is(self):
  # Owner, 2026-12-26: the companion refused to write the family's own hotel address in the room, because the
  # button rules said "do not write ... the street address in the room". Everyone in the room is on the trip.
  # A person's own location is a different rule and must survive.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  soul=(o/'SOUL.md').read_text()
  self.assertNotIn('or the street address in the room',soul)
  self.assertIn('When someone asks for the address of the hotel or of any place on the trip, write it out in the room',soul)
  self.assertIn('not a street address or a place name\n  that pinpoints the person',soul)
 def test_soul_schedules_messages_at_nine_local(self):
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  soul=(o/'SOUL.md').read_text(); tz=json.loads((ROOT/'example.handoff.json').read_text())['trip']['timezone']
  self.assertIn('09:00',soul); self.assertIn(f'09:00 {tz} time',soul)
 def test_rendered_overlay_chain_is_sonnet_then_luna_then_openrouter_haiku(self):
  # Owner, 2026-12-19: Claude Sonnet first, Luna second, Claude Haiku through OpenRouter last. Pinned whole and in
  # order so a re-render (a redeploy) cannot quietly put another model ahead of it.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  overlay=yaml.safe_load((o/'config.overlay.yaml').read_text())
  fb=overlay['fallback_providers']
  self.assertEqual(fb,[{'provider':'openai-codex','model':'gpt-6-luna'},{'provider':'openrouter','model':'anthropic/claude-haiku-5.5'}],'the fallbacks, in the owner\'s order: Luna, then OpenRouter Haiku last; no :free, ollama, astra or minimax entries')
  self.assertEqual(overlay['model'],{'default':'claude-sonnet-5-5','provider':'anthropic'})
  self.assertEqual(sum(1 for f in fb if f['provider']=='openai-codex'),1,'one Codex entry: the login is one pool, a second cannot rescue a turn that hit its limit')
  self.assertEqual(len({(f['provider'],f['model']) for f in fb}),len(fb),'a fallback listed twice')
  # Nothing stale: no Claude entry older than the families' current versions.
  for f in fb: self.assertNotRegex(f['model'],r'claude-(sonnet-[0-4]|haiku-[0-4])',f)
 def test_rendered_overlay_has_no_delegation_toolset(self):
  # 2026-11-28: Hermes's async delegation result never reaches a chat behind the
  # Kinerary relay. On the VM, of 7 `async_delegations` rows across 3 companions, 5
  # Telegram ones were `dropped` and 2 WhatsApp ones are still `pending` with 0
  # attempts: the family saw "checking..." and then nothing. The `delegation` toolset
  # holds exactly one tool (`delegate_task`), so disabling the toolset is the whole fix
  # until the return path is patched. The overlay's own `delegation:` model block is a
  # different key and stays.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  overlay=yaml.safe_load((o/'config.overlay.yaml').read_text())
  disabled=overlay['agent']['disabled_toolsets']
  self.assertIn('delegation',disabled)
  # Added to the deny list, not swapped for something already on it.
  for ts in ('terminal','code_execution','computer_use','browser','connections'): self.assertIn(ts,disabled)
  self.assertEqual(len(disabled),len(set(disabled)),'a toolset listed twice')
  self.assertEqual(overlay['delegation'],{'model':'gpt-6.2-astra','provider':'openai-codex'},'the delegation model block is not part of this change')
 HERMES_PY=Path.home()/'.hermes'/'hermes-agent'/'venv'/'bin'/'python'
 @unittest.skipUnless(HERMES_PY.exists(),'no Hermes install on this machine (CI): config-level assertions above still run')
 def test_rendered_overlay_resolves_to_no_desktop_browser_or_connector_tool_in_hermes(self):
  # The same claim against Hermes's real resolver, before check_fn filtering, so the
  # answer does not depend on whether this machine happens to have cua-driver or a
  # browser installed (the tool was reachable on the staging Mac; it failed only
  # because its backend was unavailable).
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  cfg=yaml.safe_load((o/'config.overlay.yaml').read_text()); cfg.pop('mcp_servers',None)
  home=Path(td.name)/'hermes-home'; home.mkdir(); (home/'config.yaml').write_text(yaml.safe_dump(cfg))
  prog=('import sys,json,yaml\n'
        'sys.path.insert(0,sys.argv[1])\n'
        'from hermes_cli.tools_config import _get_platform_tools\n'
        'import model_tools\n'
        'cfg=yaml.safe_load(open(sys.argv[2]))\n'
        'dis=(cfg.get("agent") or {}).get("disabled_toolsets")\n'
        'out={p:sorted(model_tools._select_tool_names(sorted(_get_platform_tools(cfg,p)),dis,True)) for p in ("telegram","cron")}\n'
        'print("RESOLVED"+json.dumps(out))\n')
  env={'PATH':'/usr/bin:/bin','HOME':td.name,'HERMES_HOME':str(home)}
  r=subprocess.run([str(self.HERMES_PY),'-c',prog,str(Path.home()/'.hermes'/'hermes-agent'),str(home/'config.yaml')],text=True,capture_output=True,env=env)
  self.assertEqual(r.returncode,0,r.stderr[-800:])
  got=json.loads(r.stdout.split('RESOLVED',1)[1])
  for plat,names in got.items():
   self.assertGreater(len(names),5,plat)  # not vacuous: the tools it needs are still there
   for need in ('skill_view','read_file','web_search','memory'): self.assertIn(need,names,plat)
   bad=[n for n in names if n in ('computer_use','manage_connections') or n.startswith('browser_') or n in ('terminal','execute_code')]
   self.assertEqual(bad,[],plat)
   # `delegation` holds only `delegate_task`; it is subtracted after the platform bundle re-lists it.
   self.assertNotIn('delegate_task',names,plat)
 def test_rendered_overlay_silences_the_codex_autoraise_notice(self):
  # #65: Hermes replays "auto-compaction was raised ..." (naming the model and
  # a `hermes config set` command) into the FIRST group reply of every fresh
  # profile. The interviewer template already sets this key; the companion had
  # no `compression` block at all. Only the notice goes: the autoraise itself,
  # a different key (`codex_gpt55_autoraise`), is left at Hermes's default.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  overlay=yaml.safe_load((o/'config.overlay.yaml').read_text())
  self.assertEqual(overlay['compression'],{'codex_gpt55_autoraise_notice':False})
 def test_rendered_overlay_switches_off_the_hermes_still_working_heartbeat(self):
  # Hermes sends "⏳ Working — 3 min — <tool>" every `agent.gateway_notify_interval` seconds
  # (default 180; gateway/run_turn.py `_run_agent_notify_long_running`) through the relay's
  # `send`, where it was taken for the companion's ANSWER. 0 is "off" (hermes_cli/config_defaults.py).
  # The family's "one moment" is the relay's own (relay/interim.ts). It must be the integer 0:
  # a string would be bridged to the environment as text and read as a number only by luck.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  overlay=yaml.safe_load((o/'config.overlay.yaml').read_text())
  self.assertIs(type(overlay['agent']['gateway_notify_interval']),int)
  self.assertEqual(overlay['agent']['gateway_notify_interval'],0)
  # the agent block's other keys are untouched
  self.assertEqual(overlay['agent']['max_turns'],30)
  self.assertIn('terminal',overlay['agent']['disabled_toolsets'])
 def test_rendered_overlay_sends_final_answers_and_the_whole_soul(self):
  # 2026-10-29, staging: a new companion on Claude Haiku (200K window, so a
  # 48K default cap) had SOUL.md's middle dropped, told the chat so in a
  # warning, and narrated each tool call as its own Telegram message.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  overlay=yaml.safe_load((o/'config.overlay.yaml').read_text())
  self.assertIs(overlay['display']['interim_assistant_messages'],False)
  self.assertIs(overlay['display']['suppress_warning_notifications'],True)
  self.assertIs(overlay['display']['turn_completion_explainer'],False,'Hermes failure explainers stay out of family chats')
  self.assertIs(overlay['display']['file_mutation_verifier'],False)
  soul=(o/'SOUL.md').read_text()
  self.assertLess(len(soul),overlay['context_file_max_chars'],'SOUL.md outgrew the pinned context_file_max_chars: raise it in config.overlay.yaml.tpl or trim the file')
 # Issue #418. The companion promised "I'll handle it with you privately" in the
 # group (france-2026, 2026-10-18) and nothing could keep the promise: it has no
 # tool that opens a conversation. The instruction lived in the SOUL and in three
 # skills; these tests read the RENDERED text of every variant, every file.
 NO_FOLLOW_UP_PHRASES=('pick it up privately','take it up with them privately','taken up with them privately','continue in the organizer-private channel','take them to the organizer-private channel','offer the stop link to the organizer privately','present a summary to the organizer privately','privately with the organizer','בפרטי')
 # Every remaining "privately" in the rendered bundle, named. None is an answer
 # to a group message: a rule about whom to message, briefing delivery (the
 # person chooses it), the organizer's own instruction, and a failure report to
 # the organizer that the group never sees, and the SOUL's account of the
 # 2026-09-13 approval loop (history, not an instruction to anyone).
 PRIVATELY_ALLOWED=('Do not privately message ordinary participants','the organizer approved privately and was told','Organizer only**: send privately to','If the organizer tells you privately','Report failures privately to the authorized organizer')
 def test_no_group_reply_promises_a_private_follow_up(self):
  for lang in ('he','en'):
   for gender in ('male','female','neutral'):
    for tone in ('warm','playful','dry'):
     d=json.loads((ROOT/'example.handoff.json').read_text()); d['trip']['default_language']=lang; d['assistant']['gender']=gender; d['assistant']['tone']=tone
     td,o,c=self.go(d); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
     files=sorted(o.rglob('*.md')); self.assertTrue(any(f.name=='SOUL.md' for f in files)); self.assertGreaterEqual(len(files),4)
     for f in files:
      text=' '.join(f.read_text().split())
      for phrase in self.NO_FOLLOW_UP_PHRASES: self.assertNotIn(phrase,text,(lang,gender,tone,f.name))
      for m in re.finditer(r'privately',text):
       around=text[max(0,m.start()-60):m.end()+60]
       self.assertTrue(any(a in around for a in self.PRIVATELY_ALLOWED),(lang,gender,tone,f.name,around))
 def test_plumbing_question_in_the_group_is_answered_not_deferred(self):
  # AC-3. Infrastructure questions used to be "picked up privately with the
  # organizer"; the group now gets a plain answer, here, naming no component.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  soul=(o/'SOUL.md').read_text()
  sec=' '.join(soul.split('## Never discuss your own plumbing')[1].split('\n## ')[0].split())
  self.assertIn('When such a question arrives in the GROUP, answer it right there',sec)
  self.assertIn('what you can and cannot do',sec)
  self.assertIn('never send it to another chat and never promise to continue elsewhere',sec)
  self.assertNotIn('do not answer it there at all',sec)
  self.assertNotIn('audience of one',sec)
 def test_daily_planning_approval_matches_soul(self):
  # AC-5. The SOUL says anyone in the group approves a plan or site change;
  # the planning skill said only the organizer does, and to present the plan to
  # the organizer privately: the two contradicted, and the second is a private
  # follow-up nobody could make.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  soul=' '.join((o/'SOUL.md').read_text().split())
  self.assertIn('Anyone in the family group can approve a plan or a site change',soul)
  skill=' '.join((o/'skills/planning/trip-daily-planning/SKILL.md').read_text().split())
  self.assertIn('Anyone in the group can approve a plan or a site change',skill)
  self.assertIn('The first clear yes from anyone there is the approval',skill)
  for stale in ('Only the organizer','can approve writing to the trip site','address the organizer','explicit organizer approval','after the organizer approves','group consensus alone','present a summary to the organizer'):
   self.assertNotIn(stale,skill,stale)
 def test_album_plan_bookings_and_ratings_are_answered_by_a_tool_call(self):
  # Trip memory S1 (2026-12-04). The Alsace companion said it could not caption album photos: the tool existed but sat
  # behind Hermes' tool_search, and the model never searched. The SOUL names the four reads, says a call is how any
  # answer about them is made (never memory, never an earlier turn), and says to search for a tool that is not listed
  # before saying it cannot.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  soul=' '.join((o/'SOUL.md').read_text().split())
  src=soul.split('## Source of truth')[1].split('## ')[0]
  self.assertIn('Anything about the album, the plan, bookings or ratings is answered by calling the tool in this turn',src)
  for tool in ('get_photos','get_phase_plan','get_bookings','get_ratings'): self.assertIn('`%s`'%tool,src,tool)
  self.assertIn('never from memory',src)
  self.assertIn('look it up with `tool_search` before you tell anyone you cannot',src)
 def test_plan_items_are_added_on_a_day_and_never_reported_as_added_unseen(self):
  # An organizer asked for "dinner on the first day"; the companion called add_plan_item with no date, the item
  # landed on no day, and the companion said "added to day 1". The planning skill and the SOUL now say: pass the
  # day, or say plainly it has none, and report "added" only when the read-back shows it on that day.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  skill=' '.join((o/'skills/planning/trip-daily-planning/SKILL.md').read_text().split())
  soul=' '.join((o/'SOUL.md').read_text().split())
  for text,name in ((skill,'skill'),(soul,'SOUL')):
   self.assertIn('Not on a day yet',text,name)
   self.assertIn('unscheduled: true',text,name)
   self.assertIn('`date`',text,name)
  self.assertIn("pass it as `date`",skill)
  self.assertIn("it has no day yet",skill)
  self.assertIn("Say \"added to <day>\" only when the read-back shows it on that day",skill)
  self.assertIn('is on **no day**',soul)
  self.assertIn('only when the read-back shows it there',soul)
 def test_shipped_skills_find_their_own_files(self):
  # trip-kml-export ran its script from $PROFILE_SKILLS_DIR, which nothing
  # defines, so on every companion the path pointed at /travel/... (#71). A
  # skill locates its files through skill_view's skill_dir, never an env var
  # or a path copied from one machine's profile.
  for f in (ROOT/'templates/skills').rglob('SKILL.md'):
   t=f.read_text(); self.assertNotIn('$PROFILE_SKILLS_DIR',t,str(f)); self.assertNotIn('/Users/',t,str(f))
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  self.assertTrue(list(o.rglob('trip-kml-export/scripts/trip_kml_export.py')),'the rendered profile must still ship the export script')
 def test_moments_work_on_every_channel_and_the_author_is_the_sender(self):
  # The bug this covers: a companion told a WhatsApp user "moments are not available there, only in Telegram", because the carried
  # skill said "Telegram only" - while add_moment is channel-neutral. And with no sender username on the turn it guessed the
  # `author` from a display name. Pinned on the RENDERED bundle, the file a profile is actually given.
  td,o,c=self.go(); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  skill=(o/'skills/travel/familytrip-companion-operations/SKILL.md').read_text()
  sec=skill.split('## Trip photos and moments',1)[1].split('\n## ',1)[0]
  # The old refusal is gone, whole.
  self.assertNotIn('**Telegram only.**',sec)
  self.assertNotIn('WhatsApp is out of scope',sec)
  self.assertNotIn('photos and moments are not available there',sec)
  self.assertNotIn('applies only in a Telegram chat',sec)
  # Moments are said to work on all three channels, under the one switch.
  self.assertIn('works the same in a Telegram chat, a WhatsApp chat and the web chat room',sec)
  self.assertIn('`trip_moments_capture`',sec)
  # What stays Telegram's is the relay's own turn and Save button, not the request.
  self.assertIn('only in a Telegram group does it hand you a `[trip-moment turn` and put a Save button on a draft',sec)
  self.assertIn('wait for a typed yes',sec)
  # The author: the username on the line, from THIS message; no line -> ask who they are, from the participant names; never someone else.
  self.assertIn("[sender's trip username: <username>]",sec)
  self.assertIn('`author`',sec)
  self.assertIn('from the line on the message they asked in',sec)
  self.assertIn('Never take the author from the display name you see',sec)
  self.assertIn('do not write the moment as anyone, and do not accept a name they type',sec)
  self.assertIn('they need to be linked with the trip first',sec)
  self.assertNotIn('who are you',sec)
  self.assertIn('A later "yes" does not change the author',sec)
  self.assertIn('ask the asker to confirm',sec)
  self.assertIn('never promise to attach a photo you cannot name',sec)
  self.assertIn('Never write a moment for someone the sender is not',sec)
  # The rules that were there before are intact.
  for kept in ('**Read the mode** with `get_photo_settings`','**Nothing worth a moment, nothing posted.**','**Quote only what the turn carries**','**Children read the site.**','**A joke or story with no photo** becomes a moment only when someone asks'):
   self.assertIn(kept,sec)

# ── #240: no example person, and no example need, reaches a companion ─────────
# SOUL.md.tpl said, as its worked example of a group-visible need, "the ramen
# place has a nut-free menu for Eitan". It was rendered verbatim into every
# companion; a companion on a trip with NO recorded needs and no Eitan on it
# told a real family a dinner had "nut-free options for Eitan". Whatever a
# prompt shows as an example, a model can hand back as a fact.
#
# The checks work on EXAMPLE SPANS, because that is the shape a model copies —
# text set off as something to say. A span is any of:
#   - a quotation on one line: "…", “…”, «…», „…“, '…', ‘…’ (a single quote
#     counts only when no letter touches its outside, so "organizer's" never
#     opens one);
#   - a markdown blockquote line (`> …`) — this package's own idiom for a
#     sample message (SOUL.md.tpl's escaping example);
#   - a line inside a ``` fence — the skills' idiom for a message template;
#   - what follows "e.g." / "for example" / "for instance" / «למשל» /
#     «לדוגמה» up to the end of the sentence, quoted or not.
# A span is "need-bearing" when it holds a health/dietary/mobility term. Three
# things are then checked, deliberately not by string-matching the one bad
# sentence (a rewording would pass that):
#  (a) a need-bearing span names no one: no capitalised Latin word except one
#      opening the span or a sentence in it; no single-letter initial ("E.");
#      no kin word pointing at a person ("for her son", «לבן שלה»); and no
#      name from EXAMPLE_NAMES in either script, in any letter case. A person
#      in such a span must be a placeholder (`<name>`), which is lower-case
#      inside angle brackets and so never matches.
#  (b) no name from EXAMPLE_NAMES appears anywhere in a rendered bundle, in any
#      letter case, unless the handoff put it there.
#  (c) (a) and (b) over the TEMPLATE SOURCES, so an edit is caught at the file
#      that was edited rather than at whatever a render happens to include.
# What this CANNOT see, every gap known on 2026-09-26 (each is pinned below as
# a case the check lets through, so a change that closes one shows up):
#  - a name not on EXAMPLE_NAMES that opens a sentence inside a need-bearing
#    span ("…nut-free menu. Lior will love it"): at a sentence start a capital
#    is grammar, and telling "Lior" from "Please" needs a name list;
#  - a Hebrew name not on EXAMPLE_NAMES (Hebrew has no capital letters), with
#    or without a prefix: «לליאור»;
#  - a name not on the list outside any need-bearing span;
#  - an example that is none of the span shapes above: plain prose with no
#    quote, blockquote, fence or "e.g." marker, or a quotation broken across
#    lines;
#  - a need term the vocabulary below does not hold.
# The list is the names this repo's own prompts use as examples (grep, #240
# handover); the Hebrew half leaves out the ones that are also ordinary words
# (גל wave, שי gift, אבי my father, אלה these, דנה judges), which would make
# the check fire on prose.
EXAMPLE_NAMES_EN=('Eitan','Noa','Sagi','Dana','Ruth','Yael','Omri','Tomer','Maya','Gal','Avi','Shai','Ella')
EXAMPLE_NAMES_HE=('נועה','שגיא','רות','יעל','עומרי','תומר','מאיה')
# איתן is also "with them" (fem.) — «לוודא איתן» is "check with them", which is
# exactly what the fix tells a companion to say. So it counts only with a
# prefix («לאיתן», for Eitan), which the preposition never takes.
HE_LETTER='\u05d0-\u05ea'
NAME_RE=re.compile(r'(?i:\b(?:'+'|'.join(EXAMPLE_NAMES_EN)+r')\b)'
 +r'|(?<!['+HE_LETTER+r'])(?:[ולבהמשכ]?(?:'+'|'.join(EXAMPLE_NAMES_HE)+r')|[ולבהמשכ]איתן)(?!['+HE_LETTER+r'])')
NEED_RE=re.compile(
 r'allerg|anaphyla|epi-?pen|\bnuts?\b|nut-free|peanut|tree.nut|sesame|shellfish|gluten|celiac|coeliac|lactose|dairy'
 r'|kosher|halal|vegan|vegetarian|pescatarian|diabet|insulin|asthma|wheelchair|mobility|medical|medication|dietary'
 r'|אלרג|אגוז|בוטנ|שומשום|גלוטן|צליאק|לקטוז|כשר|חלאל|טבעונ|צמחונ|סוכרת|אינסולין|אסתמה|כיסא גלגלים|תרופ',re.I)
# Bounded, so an unmatched quote cannot swallow a page.
QUOTE_RE=re.compile(r'"([^"\n]{3,300})"|“([^”\n]{3,300})”|«([^»\n]{3,300})»|„([^“\n]{3,300})“'
 r"|(?<![\w'])'([^'\n]{3,300})'(?![\w'])|‘([^’\n]{3,300})’")
EXAMPLE_MARK_RE=re.compile(r'(?:\be\.g\.|\bfor (?:example|instance)\b|למשל|לדוגמה)[:,]?\s*(.{3,300}?)(?=[.;!?](?:\s|$)|$)',re.I)
BLOCKQUOTE_RE=re.compile(r'^\s*>\s?(.{3,})$')
CAPITAL_RE=re.compile(r'(?<![\w<`$])[A-Z][a-z]+')
INITIAL_RE=re.compile(r'(?<![\w.])[A-Z]\.(?![\w.])')
KIN_RE=re.compile(r'\b(?:his|her|their|your|my|our|the)\s+(?:son|daughter|kids?|child(?:ren)?|husband|wife|partner'
 r'|mom|mum|mother|dad|father|grandma|grandmother|grandpa|grandfather|baby|toddler|brother|sister)\b'
 # Hebrew kin needs the possessive: bare בן/בת is also "aged" («בן 12»).
 r'|(?<!['+HE_LETTER+r'])[ולבהמשכ]?ה?(?:בן|בת|ילד|ילדה|אח|אחות)\s+של(?:ה|ו|כם|כן|ך|נו|י)(?!['+HE_LETTER+r'])'
 r'|(?<!['+HE_LETTER+r'])[ולבהמשכ]?(?:בנה|בתה|בנו|בתו|סבתא|סבא)(?!['+HE_LETTER+r'])',re.I)
TEXT_SUFFIXES={'.md','.tpl','.py','.json','.yaml','.txt'}

def example_spans(text):
 """Every (line number, span) a model could take as a sentence to say."""
 fenced=False
 for n,line in enumerate(text.splitlines(),1):
  if line.lstrip().startswith('```'): fenced=not fenced; continue
  if fenced and line.strip(): yield n,line.strip()
  m=BLOCKQUOTE_RE.match(line)
  if m: yield n,m.group(1)
  for m in QUOTE_RE.finditer(line): yield n,next(g for g in m.groups() if g is not None)
  for m in EXAMPLE_MARK_RE.finditer(line): yield n,m.group(1)

def need_quote_problems(text):
 """(a): every example span that holds a need term and also names someone."""
 out=[]
 for n,span in example_spans(text):
  if not NEED_RE.search(span): continue
  # A capital that opens the span, a sentence or a bullet inside it is
  # grammar, not a name. Anything else capitalised is someone.
  named=[w.group(0) for w in CAPITAL_RE.finditer(span)
         if not re.search(r'(^|[.!?:;—–]\s*)[\s(*_\'"•·>-]*$',span[:w.start()])]
  named+=INITIAL_RE.findall(span)+KIN_RE.findall(span)+NAME_RE.findall(span)
  if named: out.append(f'line {n}: "{span}" names {sorted(set(named))}')
 return out

def example_name_problems(text,roster=()):
 """(b): every example name in the text that the roster did not supply."""
 given={w.casefold() for r in roster for w in r.split()}
 out=[]
 for n,line in enumerate(text.splitlines(),1):
  for m in NAME_RE.finditer(line):
   name=m.group(0)
   if name.casefold() in given or name[1:].casefold() in given: continue
   out.append(f'line {n}: {name!r} in {line.strip()[:120]!r}')
 return out

def text_files(root):
 return [p for p in sorted(root.rglob('*')) if p.is_file() and p.suffix in TEXT_SUFFIXES]

# A roster with nobody from EXAMPLE_NAMES, obviously fictional, and no needs:
# the exact case the incident happened in — nothing on file to contradict an
# example.
FICTIONAL_ORGANIZER='Orla Brightwater'
FICTIONAL_ASSISTANT='Pim'

class NoExamplePeople(unittest.TestCase):
 def render_empty_needs(self):
  d=json.loads((ROOT/'example.handoff.json').read_text())
  d['organizer']['display_name']=FICTIONAL_ORGANIZER
  d['assistant']['name']=FICTIONAL_ASSISTANT; d['assistant']['name_en']=FICTIONAL_ASSISTANT
  d['interview']['participant_needs']=[]
  td,o,c=Tests.go(self,d); self.addCleanup(td.cleanup); self.assertEqual(c.returncode,0,c.stderr)
  return o

 def test_the_checks_are_not_vacuous(self):
  # Each check must fire on the sentence that reached a family, in both of
  # the forms it was delivered in, and on a Hebrew name — or a green run
  # proves nothing.
  self.assertTrue(need_quote_problems('so name it ("the ramen place has a nut-free menu for Eitan")'))
  self.assertTrue(need_quote_problems('«אפשרויות ללא אגוזים (מתאים ל‑Eitan)»'))
  self.assertTrue(need_quote_problems('“יש שם תפריט ללא גלוטן לנועה”'))
  self.assertTrue(need_quote_problems('"Dana can have the gluten-free pasta"'))
  self.assertTrue(example_name_problems('a menu for Eitan'))
  self.assertTrue(example_name_problems('מתאים לאיתן'))
  self.assertEqual(example_name_problems('כדאי לוודא איתן לפני שיוצאים'),[])
  # Round-2 rewordings of the incident, each one a shape the first lint let through.
  for caught in ('"the ramen place has a nut-free menu for eitan"',
                 '"the ramen place has a nut-free menu for E."',
                 "so name it ('the ramen place has a nut-free menu for Lior')",
                 '> the ramen place has a nut-free menu for Lior',
                 '```\nthe ramen place has a nut-free menu for Lior\n```',
                 'name it, e.g. the ramen place has a nut-free menu for Lior.',
                 'למשל: יש שם תפריט ללא גלוטן לבן שלה',
                 '"the ramen place has a nut-free menu for her son"'):
   self.assertTrue(need_quote_problems(caught),caught)
  # Known gaps, pinned so closing one is noticed (see the header).
  for gap in ('"the ramen place has a nut-free menu. Lior will love it"',
              '"יש שם תפריט ללא אגוזים לליאור"',
              'the ramen place has a nut-free menu for Lior'):
   self.assertEqual(need_quote_problems(gap),[],gap)
  # …and must NOT fire on the forms the fix uses, or on ordinary prose.
  self.assertEqual(need_quote_problems('"<venue>\'s site lists a <need> option for <name>; I couldn\'t confirm it"'),[])
  self.assertEqual(need_quote_problems('"Nut-free options are listed online; please check with the venue"'),[])
  self.assertEqual(need_quote_problems('"• Remember what people need — diets, allergies, preferences"'),[])
  self.assertEqual(need_quote_problems("the organizer's choice; a need's visibility isn't 'group' by default"),[])
  self.assertEqual(example_name_problems('Galapagos, Avignon, Mayan ruins, gallery'),[])
  self.assertEqual(example_name_problems('Eitan, Noa',roster=('Eitan','Noa')),[])

 def test_rendered_companion_pairs_no_person_with_a_need(self):
  o=self.render_empty_needs()
  soul=(o/'SOUL.md').read_text()
  # The scan reads the text that names people: the organizer is in it.
  self.assertIn(FICTIONAL_ORGANIZER,soul)
  problems=[]
  for p in text_files(o):
   if p.suffix=='.json': continue
   problems+=[f'{p.relative_to(o)}: {x}' for x in need_quote_problems(p.read_text())]
  self.assertEqual(problems,[],'a quoted example pairs a person with a need — a model can repeat it as a fact (#240)')

 def test_rendered_companion_names_no_one_outside_the_roster(self):
  o=self.render_empty_needs()
  problems=[]
  for p in text_files(o):
   problems+=[f'{p.relative_to(o)}: {x}' for x in example_name_problems(p.read_text(),roster=(FICTIONAL_ORGANIZER,FICTIONAL_ASSISTANT))]
  self.assertEqual(problems,[],'an example name reaches a companion whose roster does not have it (#240)')

 def test_template_sources_use_placeholders_for_people(self):
  # (c) the lint on the sources: whatever an edit puts back, it is caught in
  # the file that was edited, before any render.
  problems=[]
  for p in text_files(ROOT/'templates'):
   t=p.read_text()
   problems+=[f'{p.relative_to(ROOT)}: {x}' for x in need_quote_problems(t)+example_name_problems(t)]
  self.assertEqual(problems,[],'write example people as <name> and needs as <need> (#240)')

 def test_the_need_rules_survive_the_fix(self):
  # The fix must not over-correct: a recorded group-visible need is still
  # named when it matters, an organizer-visible one is still planned around
  # without naming, a critical one still needs a confirmed place — and the
  # new rules are present. Asserted on the RENDERED text, section by section.
  soul=(self.render_empty_needs()/'SOUL.md').read_text()
  privacy=soul.split('## Privacy and learning',1)[1].split('\n## ',1)[0]
  self.assertIn('`"group"`: the family knows, so when it matters name the person by their roster name',privacy)
  self.assertIn('plan around it without naming the person or the need',privacy)
  self.assertIn('A `critical` one, an allergy, is never optional',privacy)
  self.assertIn('A need is a recorded fact, never an inference',privacy)
  self.assertIn('With nothing recorded and nothing said',privacy)
  # A need the interview filed for the whole group is a standing instruction,
  # not a participant need; the rule must count it or it drops a real allergy.
  self.assertIn('is a `standing_instructions` entry',privacy)
  self.assertIn('never pin it on somebody',privacy)
  # Round 2: a need saved earlier (memory, a trip rule, the organizer's DM)
  # still exists; a chat-told need is organizer-only; people who are named in
  # the conversation but not on the roster can still be spoken of.
  self.assertIn("or earlier and you saved it to this trip's memory or as a trip rule",privacy)
  self.assertIn('A need told to you in chat has no `visibility` of its own: it is organizer-only',privacy)
  self.assertIn('nor named to you in this conversation, and never introduce a person nobody named',privacy)
  self.assertNotIn('never name anyone who is not on it',privacy)
  self.assertIn('never stated flatly',privacy)

if __name__=='__main__': unittest.main()
