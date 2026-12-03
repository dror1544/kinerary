/**
 * What counts as a request to save the photos the relay has seen: wording that names where they are or who sent them is a request,
 * and a bare "the photos" or a sentence with more in it is not (the relay answers these itself, so it stays narrow).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseSaveRequest, plainRequestText } from "../src/relay/photo-requests.js";

const parse = (text: string) => parseSaveRequest(plainRequestText(text, ["Liv"]));

describe("requests about the photos in the group", () => {
  for (const text of [
    "Liv, upload the photos from the group",
    "save the photos from the chat",
    "add all the pictures above",
    "upload the photos I sent",
    "please save the photos we sent earlier to the album",
    "upload all photos from the whatsapp group to the trip",
    "תעלה את התמונות מהקבוצה",
    "תשמרי את כל התמונות ששלחתי למעלה",
    "הוסיפי את התמונות מהצ'אט לאלבום",
  ]) {
    test(`"${text}" is a request for the recent photos`, () => assert.equal(parse(text), "last"));
  }

  for (const text of [
    "save the photos",
    "upload the photos from the group to my cousin and tell me what you think of the light",
    "what photos are in the group?",
    "I like the photos from the group",
    "תעלה את התמונות",
    "save this",
  ]) {
    test(`"${text}" is not a request for the recent photos`, () => assert.notEqual(parse(text), "last"));
  }

  test("the earlier phrases still work", () => {
    assert.equal(parse("save the last photos"), "last");
    assert.equal(parse("save this photo"), "this");
    assert.equal(parse("שמור את התמונות האחרונות"), "last");
  });
});
