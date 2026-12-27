import assert from "node:assert/strict";
import test from "node:test";
import { createAgentScopedStorage } from "./browser-storage.ts";
import { newSessionDeepLink, sessionDeepLink } from "./session-links.ts";

function makeMemoryStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    key(i) { return Array.from(map.keys())[i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    _raw: map,
  };
}

test("isolates workspace/machine keys per Hub agent while sharing global UI preferences", () => {
  const raw = makeMemoryStorage();
  const macStorage = createAgentScopedStorage(raw, "mac-mini");
  const gpuStorage = createAgentScopedStorage(raw, "gpu-4090");

  macStorage.setItem("pi-web:last-open-by-workspace", JSON.stringify({ "/Users/a": "s1" }));
  gpuStorage.setItem("pi-web:last-open-by-workspace", JSON.stringify({ "/home/gpu": "s2" }));
  macStorage.setItem("pi-theme", "dark");

  assert.equal(macStorage.getItem("pi-web:last-open-by-workspace"), JSON.stringify({ "/Users/a": "s1" }));
  assert.equal(gpuStorage.getItem("pi-web:last-open-by-workspace"), JSON.stringify({ "/home/gpu": "s2" }));
  // Global preference stays shared.
  assert.equal(gpuStorage.getItem("pi-theme"), "dark");
});

test("session deep links preserve active Hub agent only when Hub mode is active", () => {
  const prev = globalThis.__piHubActiveAgent;
  try {
    globalThis.__piHubActiveAgent = null;
    assert.equal(sessionDeepLink("s-1"), "?session=s-1");
    assert.equal(newSessionDeepLink("/work"), "?cwd=%2Fwork");

    globalThis.__piHubActiveAgent = "gpu-4090";
    assert.equal(sessionDeepLink("s-1"), "?agent=gpu-4090&session=s-1");
    assert.equal(newSessionDeepLink("/work"), "?agent=gpu-4090&cwd=%2Fwork");
  } finally {
    globalThis.__piHubActiveAgent = prev;
  }
});
