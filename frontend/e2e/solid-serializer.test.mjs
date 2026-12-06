import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { createComponent, createResource, Suspense } from "solid-js";
import { renderToStringAsync, ssr } from "solid-js/web";

const requireFromSolid = createRequire(createRequire(import.meta.url).resolve("solid-js/package.json"));
const { fromCrossJSON, toCrossJSON } = requireFromSolid("seroval");

test("patched serializer preserves structured values", () => {
  const input = { marker: "fixture", map: new Map([["item", 3]]), html: "</script>" };
  assert.deepEqual(fromCrossJSON(toCrossJSON(input), {}), input);
});

test("Solid server rendering serializes an asynchronous resource", async () => {
  const html = await renderToStringAsync(() => {
    const [resource] = createResource(() => Promise.resolve({ marker: "solid-resource-fixture" }));
    return createComponent(Suspense, {
      fallback: "pending",
      get children() {
        return ssr(`<strong>${resource()?.marker ?? "pending"}</strong>`);
      },
    });
  });
  assert.match(html, /<strong>solid-resource-fixture<\/strong>/);
  assert.ok((html.match(/solid-resource-fixture/g) || []).length >= 2, "resource should also be serialized for hydration");
});
