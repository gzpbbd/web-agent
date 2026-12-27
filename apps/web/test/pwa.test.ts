import assert from "node:assert/strict";
import { test } from "node:test";
import { canRegisterServiceWorker, isIosDevice, isStandaloneMode } from "../src/lib/pwa.ts";

test("standalone comes from the display-mode media query or iOS navigator.standalone", () => {
  assert.equal(isStandaloneMode(true, false), true);
  assert.equal(isStandaloneMode(false, true), true);
  assert.equal(isStandaloneMode(false, false), false);
});

test("iOS detection covers iPhone/iPad and touch-capable Macintosh (iPadOS 13+)", () => {
  assert.equal(isIosDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", 5), true);
  assert.equal(isIosDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 0), false);
  assert.equal(isIosDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5), true);
  assert.equal(isIosDevice("Mozilla/5.0 (Linux; Android 14; Pixel 8)", 5), false);
});

test("service worker is only registered in production, on a secure context, with SW support", () => {
  assert.equal(canRegisterServiceWorker({ prod: true, hasServiceWorker: true, secureContext: true }), true);
  assert.equal(canRegisterServiceWorker({ prod: false, hasServiceWorker: true, secureContext: true }), false);
  assert.equal(canRegisterServiceWorker({ prod: true, hasServiceWorker: false, secureContext: true }), false);
  assert.equal(canRegisterServiceWorker({ prod: true, hasServiceWorker: true, secureContext: false }), false);
});
