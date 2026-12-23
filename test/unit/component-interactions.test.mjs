import test from "node:test";
import assert from "node:assert/strict";
import { isImageFile, transferImages } from "../../web/src/shared/image-transfer.ts";
import { inlineEditKey } from "../../web/src/shared/inline-edit.ts";
import { nextTabIndex } from "../../web/src/shared/tab-navigation.ts";

test("horizontal tab navigation wraps and leaves unrelated keys to the caller", () => {
  assert.equal(nextTabIndex("ArrowLeft", 0, 4), 3);
  assert.equal(nextTabIndex("ArrowRight", 3, 4), 0);
  assert.equal(nextTabIndex("ArrowLeft", 2, 4), 1);
  assert.equal(nextTabIndex("ArrowRight", 1, 4), 2);
  assert.equal(nextTabIndex("Home", 2, 4), 0);
  assert.equal(nextTabIndex("End", 1, 4), 3);
  assert.equal(nextTabIndex("Tab", 1, 4), -1);
  assert.equal(nextTabIndex("ArrowDown", 1, 4), -1);
});

function editKey(key, options = {}) {
  const result = { prevented: false, stopped: false, actions: [] };
  inlineEditKey({
    key, ...options,
    preventDefault() { result.prevented = true; },
    stopPropagation() { result.stopped = true; },
    currentTarget: { blur() { result.actions.push("blur"); } },
  }, () => result.actions.push("cancel"));
  return result;
}

test("inline editing commits on blur for Enter and cancels before blur for Escape", () => {
  assert.deepEqual(editKey("Enter"), { prevented: true, stopped: true, actions: ["blur"] });
  assert.deepEqual(editKey("Escape"), { prevented: true, stopped: true, actions: ["cancel", "blur"] });
});

test("inline editing leaves composition and ordinary keys untouched", () => {
  const untouched = { prevented: false, stopped: false, actions: [] };
  for (const key of ["Enter", "Escape"]) {
    assert.deepEqual(editKey(key, { isComposing: true }), untouched);
    assert.deepEqual(editKey(key, { keyCode: 229 }), untouched);
  }
  assert.deepEqual(editKey("Tab"), untouched);
});

const image = new File([], "clipboard", { type: "image/png" });
const text = new File([], "not-an-image.png", { type: "text/plain" });
const item = file => ({ kind: "file", getAsFile: () => file });

test("image transfers prefer direct images without duplicating matching items", () => {
  assert.equal(isImageFile(image), true);
  assert.equal(isImageFile(text), false);
  const unnamedType = new File([], "photo.JPG");
  assert.equal(isImageFile(unnamedType), true);
  assert.deepEqual(transferImages({
    files: [image, text, unnamedType], items: [item(image), item(unnamedType)],
  }), [image, unnamedType]);
});

test("items-only transfers ignore strings, missing files and non-images", () => {
  assert.deepEqual(transferImages(null), []);
  const items = [{ kind: "string" }, item(null), item(text), item(image)];
  assert.deepEqual(transferImages({ files: [], items }), [image]);
  assert.deepEqual(transferImages({ files: [text], items }), [image]);
});
