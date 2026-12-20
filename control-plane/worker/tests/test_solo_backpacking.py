"""The build half of docs/specs/sprint-10/x-interview-solo-and-backpacking.md.

AC-1 (the labels), AC-7 (the one-traveller organizer when the answer is absent), AC-8 (food needs of one traveller),
AC-11 (the solo rule block), AC-12 (a stored style is ignored with the switch off), AC-15 (the backpacking rule block and
the daily budget). No database: `transform_intake` is a pure function and the switch block is passed in as the provisioner
reads it (`feature_block.resolve_features`).

Contract shape with two producers (`phases[].planned` and `phases[].venues`): not touched by this change, and not
exercised here — the intakes below carry no phases.
"""
from __future__ import annotations

import logging
import re
import unittest
from datetime import date
from pathlib import Path

from control_plane_worker.transformer import (
    _BACKPACKING_RULES,
    _SOLO_RULES,
    _resolve_organizers,
    _derive_participants_and_families,
    transform_intake,
)

TODAY = date(2026, 12, 19)
ON = {"backpacker_trips": True}


def _choice(option_id: str) -> dict:
    return {"kind": "choice", "option_id": option_id, "schema_version": 3, "other_text": None}


def _text(value: str) -> dict:
    return {"kind": "text", "schema_version": 3, "text": value}


def _structured(value) -> dict:
    return {"kind": "structured", "schema_version": 3, "data": value}


def _multi(*option_ids: str) -> dict:
    return {"kind": "multi_choice", "option_ids": list(option_ids), "schema_version": 3, "other_text": None}


def intake(**extra) -> dict:
    base = {
        "trip_type": _choice("friends"),
        "destination": _text("Peru"),
        "departure_date": _text("2027-03-01"),
        "return_date": _text("2027-03-20"),
        "travelers": _structured([{"name": "Dana"}]),
        "bot_name": _text("Rio"),
        "bot_gender": _choice("neutral"),
        "bot_tone": _choice("warm"),
    }
    base.update(extra)
    return base


def instructions(config: dict) -> list[dict]:
    return (config.get("agent") or {}).get("standing_instructions", [])


def texts(config: dict, lang: str = "en") -> list[str]:
    return [i["text"][lang] for i in instructions(config)]


class LabelsTests(unittest.TestCase):
    """AC-1: the transformer's trip-type labels know Friends and Solo."""

    def test_friends_and_solo_label_the_trip_not_the_raw_option_id(self) -> None:
        for option, label in (("friends", "Friends"), ("solo", "Solo")):
            config = transform_intake(intake(trip_type=_choice(option)), today=TODAY)
            self.assertIn(label, config["meta"]["title"], option)
            self.assertNotIn(option, config["meta"]["title"].lower().replace(label.lower(), ""), option)


class SingleTravellerOrganizerTests(unittest.TestCase):
    """AC-7, build side: no answer and exactly one named traveller is that traveller."""

    def test_no_answer_one_traveller_is_the_organizer(self) -> None:
        config = transform_intake(intake(), today=TODAY)
        organizers = config["agent"]["organizers"]
        self.assertEqual(organizers, [config["participants"][0]["username"]])
        self.assertEqual(len(organizers), 1)

    def test_no_answer_two_travellers_is_still_nobody(self) -> None:
        config = transform_intake(intake(travelers=_structured([{"name": "Dana"}, {"name": "Omri"}])), today=TODAY)
        self.assertNotIn("organizers", config["agent"])

    def test_no_travellers_at_all_is_nobody(self) -> None:
        participants, _ = _derive_participants_and_families([])
        self.assertEqual(_resolve_organizers({}, participants), [])

    def test_an_answer_that_names_nobody_is_not_replaced_by_a_guess(self) -> None:
        config = transform_intake(intake(organizer_identity=_text("Yossi")), today=TODAY)
        self.assertNotIn("organizers", config["agent"])

    def test_an_answer_that_matches_is_unchanged(self) -> None:
        config = transform_intake(intake(organizer_identity=_text("Dana")), today=TODAY)
        self.assertEqual(config["agent"]["organizers"], [config["participants"][0]["username"]])

    def test_a_name_with_no_age_or_family_builds(self) -> None:
        config = transform_intake(intake(), today=TODAY)
        self.assertEqual(len(config["participants"]), 1)
        self.assertNotIn("age", config["participants"][0])


class SingleTravellerDietaryTests(unittest.TestCase):
    """AC-8: every ticked need is that traveller's; today's default visibility."""

    def test_needs_attach_to_the_one_traveller_and_no_group_instruction_is_made(self) -> None:
        config = transform_intake(intake(dietary=_multi("vegan", "nut_allergy")), today=TODAY)
        needs = config["participants"][0]["needs"]
        self.assertEqual([n["type"] for n in needs], ["dietary", "allergy"])
        self.assertFalse(any("Everyone" in t or "In the group" in t for t in texts(config)))

    def test_default_visibility_is_shared_when_nothing_was_answered(self) -> None:
        config = transform_intake(intake(dietary=_multi("vegan")), today=TODAY)
        self.assertEqual(config["participants"][0]["needs"][0]["visibility"], "group")

    def test_a_stored_organizer_only_answer_is_never_widened(self) -> None:
        config = transform_intake(intake(dietary=_multi("vegan"), dietary_visibility=_choice("organizer")), today=TODAY)
        self.assertEqual(config["participants"][0]["needs"][0]["visibility"], "organizer")

    def test_an_unrecognised_visibility_fails_safe_to_organizer(self) -> None:
        config = transform_intake(intake(dietary=_multi("vegan"), dietary_visibility=_choice("everybody")), today=TODAY)
        self.assertEqual(config["participants"][0]["needs"][0]["visibility"], "organizer")

    def test_a_stored_scope_for_someone_else_is_ignored(self) -> None:
        config = transform_intake(intake(dietary=_multi("vegan"), dietary_scope=_structured({"vegan": ["Omri"]})), today=TODAY)
        self.assertEqual(len(config["participants"][0]["needs"]), 1)

    def test_none_of_these_adds_nothing(self) -> None:
        config = transform_intake(intake(dietary=_multi("none")), today=TODAY)
        self.assertNotIn("needs", config["participants"][0])

    def test_two_travellers_keep_todays_scope_rules(self) -> None:
        config = transform_intake(
            intake(travelers=_structured([{"name": "Dana"}, {"name": "Omri"}]), dietary=_multi("vegan"),
                   dietary_scope=_structured({"vegan": ["Omri"]})),
            today=TODAY,
        )
        by_name = {p["name"]: p for p in config["participants"]}
        self.assertNotIn("needs", by_name["Dana"])
        self.assertEqual(len(by_name["Omri"]["needs"]), 1)


class SoloRuleBlockTests(unittest.TestCase):
    """AC-11: exactly one traveller adds the solo block, organizer-visible."""

    def test_one_traveller_gets_the_three_rules(self) -> None:
        config = transform_intake(intake(), today=TODAY)
        solo = [i for i in instructions(config) if i["text"]["en"] in {r["en"] for r in _SOLO_RULES}]
        self.assertEqual(len(solo), 3)
        self.assertEqual([i["text"]["en"] for i in solo], [r["en"] for r in _SOLO_RULES])
        self.assertTrue(all(i["visibility"] == "organizer" for i in solo))

    def test_the_wording_is_the_specified_one(self) -> None:
        en = [r["en"] for r in _SOLO_RULES]
        self.assertEqual(en[0], 'This is a one-person trip. Speak to one person. Do not say "everyone" or "the group" and do not propose votes.')
        self.assertEqual(en[1], "When suggesting a room, a tour or a transfer, say whether the price is per person or per room.")
        self.assertEqual(en[2], "When asked for ideas, include places where solo travellers easily meet others.")

    def test_the_roster_decides_not_the_trip_type(self) -> None:
        for trip_type in ("solo", "family", "friends"):
            one = transform_intake(intake(trip_type=_choice(trip_type)), today=TODAY)
            self.assertTrue(any("one-person trip" in t for t in texts(one)), trip_type)
        two = transform_intake(intake(trip_type=_choice("solo"), travelers=_structured([{"name": "Dana"}, {"name": "Omri"}])), today=TODAY)
        self.assertFalse(any("one-person trip" in t for t in texts(two)))

    def test_every_rule_has_both_languages(self) -> None:
        for rule in (*_SOLO_RULES, *_BACKPACKING_RULES):
            self.assertTrue(rule["en"].strip() and rule["he"].strip())


class BackpackingSwitchOffTests(unittest.TestCase):
    """AC-12, build side: with the switch off a stored style and budget are ignored."""

    STORED = dict(trip_style=_choice("backpacking"), daily_budget=_text("40 dollars"), trip_pace=_choice("balanced"))

    def test_off_in_every_form_ignores_both_answers(self) -> None:
        for features in (None, {}, {"backpacker_trips": False}, {"backpacker_trips": "true"}, {"backpacker_trips": 1},
                         {"other_switch": True}, "backpacker_trips"):
            config = transform_intake(intake(**self.STORED), today=TODAY, features=features)  # type: ignore[arg-type]
            joined = " ".join(texts(config))
            self.assertNotIn("backpacking trip", joined, features)
            self.assertNotIn("40 dollars", joined, features)
            self.assertIn("Balanced pace", joined, f"the pace instruction stays: {features!r}")

    def test_a_caller_that_never_passed_the_switch_is_logged_not_silent(self) -> None:
        with self.assertLogs("control_plane_worker.transformer", level="WARNING") as captured:
            transform_intake(intake(**self.STORED), today=TODAY)
        self.assertTrue(any("features_not_supplied" in line for line in captured.output))
        # Told "off" is a decision, not a gap: no warning.
        # (a sentinel keeps `assertLogs` happy on interpreters without `assertNoLogs`, 3.10+)
        with self.assertLogs("control_plane_worker.transformer", level="WARNING") as quiet:
            logging.getLogger("control_plane_worker.transformer").warning("sentinel")
            transform_intake(intake(**self.STORED), today=TODAY, features={})
        self.assertFalse(any("features_not_supplied" in line for line in quiet.output))

    def test_no_features_argument_is_off(self) -> None:
        config = transform_intake(intake(**self.STORED), today=TODAY)
        self.assertNotIn("backpacking trip", " ".join(texts(config)))

    def test_switch_off_builds_exactly_what_an_intake_without_the_answers_builds(self) -> None:
        with_answers = transform_intake(intake(**self.STORED), today=TODAY)
        without = transform_intake(intake(trip_pace=_choice("balanced")), today=TODAY)
        # `meta.deploymentNonce` is random per build; everything else must be identical.
        for config in (with_answers, without):
            config["meta"].pop("deploymentNonce", None)
        self.assertEqual(with_answers, without)


class BackpackingBlockTests(unittest.TestCase):
    """AC-15: switch on and Backpacking."""

    def backpacking(self, **extra) -> dict:
        return transform_intake(intake(trip_style=_choice("backpacking"), **extra), today=TODAY, features=ON)

    def test_the_eight_rules_in_order_organizer_visible(self) -> None:
        config = self.backpacking()
        rules = [i for i in instructions(config) if i["text"]["en"] in {r["en"] for r in _BACKPACKING_RULES}]
        self.assertEqual(len(rules), 8)
        self.assertEqual([i["text"]["en"] for i in rules], [r["en"] for r in _BACKPACKING_RULES])
        self.assertTrue(all(i["visibility"] == "organizer" for i in rules))

    def test_the_wording_is_the_specified_one(self) -> None:
        en = [r["en"] for r in _BACKPACKING_RULES]
        self.assertTrue(en[0].startswith("This is a backpacking trip on a tight budget, meant to last as long as the money does."))
        self.assertTrue(en[3].endswith("never state a border rule, a price or an opening time from memory."))
        self.assertTrue(en[7].startswith("Stay quiet by default: no daily briefing unless asked for."))

    def test_the_daily_budget_is_quoted_in_the_persons_own_words(self) -> None:
        config = self.backpacking(daily_budget=_text("about 40 dollars, hostels included"))
        quoted = [t for t in texts(config) if "about 40 dollars, hostels included" in t]
        self.assertEqual(len(quoted), 1)
        self.assertEqual(quoted[0], 'The traveller aims for about "about 40 dollars, hostels included" a day, lodging included. '
                                    'Keep suggestions inside it and say so when one is not.')
        hebrew = [t for t in texts(config, "he") if "about 40 dollars, hostels included" in t]
        self.assertEqual(len(hebrew), 1)

    def test_no_budget_answer_means_no_budget_instruction(self) -> None:
        config = self.backpacking()
        self.assertFalse(any("a day, lodging included" in t for t in texts(config)))
        blank = self.backpacking(daily_budget=_text("   "))
        self.assertFalse(any("a day, lodging included" in t for t in texts(blank)))

    def test_no_pace_instruction_even_when_a_pace_is_stored(self) -> None:
        config = self.backpacking(trip_pace=_choice("intense"))
        self.assertFalse(any("pace" in t.lower() and "Intense" in t for t in texts(config)))
        self.assertFalse(any(t.startswith(("Easygoing pace", "Balanced pace", "Intense pace")) for t in texts(config)))

    def test_planned_with_the_switch_on_adds_nothing_and_keeps_the_pace(self) -> None:
        config = transform_intake(intake(trip_style=_choice("planned"), daily_budget=_text("40 a day"), trip_pace=_choice("balanced")),
                                  today=TODAY, features=ON)
        joined = " ".join(texts(config))
        self.assertNotIn("backpacking trip", joined)
        self.assertNotIn("40 a day", joined)
        self.assertIn("Balanced pace", joined)

    def test_no_style_stored_with_the_switch_on_is_an_ordinary_trip(self) -> None:
        config = transform_intake(intake(trip_pace=_choice("balanced")), today=TODAY, features=ON)
        self.assertNotIn("backpacking trip", " ".join(texts(config)))
        self.assertIn("Balanced pace", " ".join(texts(config)))

    def test_a_group_backpacking_trip_has_the_backpacking_block_and_no_solo_block(self) -> None:
        config = self.backpacking(travelers=_structured([{"name": "Dana"}, {"name": "Omri"}]))
        joined = " ".join(texts(config))
        self.assertIn("backpacking trip", joined)
        self.assertNotIn("one-person trip", joined)

    def test_solo_and_backpacking_together(self) -> None:
        joined = " ".join(texts(self.backpacking()))
        self.assertIn("one-person trip", joined)
        self.assertIn("backpacking trip", joined)

    def test_the_hebrew_is_singular_and_has_no_slash_forms(self) -> None:
        for rule in (*_SOLO_RULES, *_BACKPACKING_RULES):
            he = rule["he"]
            self.assertIsNone(re.search(r"[א-ת]/[א-ת]", he), he)
            self.assertIsNone(re.search(r"\b(תנו|ספרו|בדקו|הציעו|אתם|שלכם|לכם)\b", he), he)

    def test_the_open_question_marker_for_an_unsettled_trip_type_is_untouched(self) -> None:
        config = transform_intake(
            intake(trip_type={"kind": "choice_other", "option_id": None, "schema_version": 3, "other_text": "cousins reunion"}),
            today=TODAY,
        )
        marked = [i for i in instructions(config) if i.get("open_question") == "trip_type"]
        self.assertEqual(len(marked), 1)


class ProvisionerPassesTheSwitchTests(unittest.TestCase):
    """The loud half of a silent failure: a switch that is ON in the interview and never reaches `transform_intake`.

    `transform_intake(features=...)` defaults to off, so a call site that does not pass the block builds every Backpacking
    trip without its rules and nothing fails. Both call sites in the provisioner must pass it, and the registry mirror must
    name the switch (`feature_block.REGISTERED_SWITCHES`, which `test_feature_block` also pins to the JavaScript registry).
    """

    def test_every_transform_intake_call_in_the_provisioner_passes_features(self) -> None:
        source = (Path(__file__).resolve().parents[1] / "control_plane_worker" / "provisioner.py").read_text(encoding="utf-8")
        calls = [m.start() for m in re.finditer(r"transform_intake\(", source)]
        calls = [i for i in calls if not source[max(0, i - 8):i].endswith("import ")]
        self.assertGreaterEqual(len(calls), 2)
        for index in calls:
            opening = source.index("(", index)
            depth, end = 0, opening
            for end in range(opening, len(source)):
                depth += source[end] == "("
                depth -= source[end] == ")"
                if depth == 0:
                    break
            self.assertIn("features=", source[index:end], "a transform_intake call that does not pass the switch block")

    def test_the_worker_registry_mirror_knows_the_switch(self) -> None:
        from control_plane_worker.feature_block import REGISTERED_SWITCHES

        self.assertIn("backpacker_trips", REGISTERED_SWITCHES)


if __name__ == "__main__":
    unittest.main()
