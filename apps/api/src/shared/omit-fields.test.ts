import assert from "node:assert/strict";
import { test } from "vitest";
import { omitFields } from "./omit-fields";

test("metadata projection omits only the requested fields and preserves the source", () => {
  const source = { id: "internal", userId: "scope", _etag: "v1", productId: "product", price: 0 };
  assert.deepEqual(omitFields(source, ["id", "userId", "_etag"]), { productId: "product", price: 0 });
  assert.equal(source._etag, "v1");
  assert.equal(source.id, "internal");
});
