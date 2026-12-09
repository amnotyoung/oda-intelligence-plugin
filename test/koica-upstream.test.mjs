import assert from "node:assert/strict";
import test from "node:test";
import { stableJson } from "../scripts/check-gateway-contract.mjs";
import { readToolCatalog } from "../scripts/observe-koica-tools.mjs";

function client(listTools, name = "koica-reg") {
  return { getServerVersion: () => ({ name }), listTools };
}

test("paged and reordered listings produce the same catalog and schema changes are visible", async () => {
  const a = { name: "search", inputSchema: { type: "object" } };
  const b = { name: "read", description: "Read an article" };
  const paged = await readToolCatalog(client(({ cursor }) =>
    cursor === "next" ? { tools: [a] } : { tools: [b], nextCursor: "next" }));
  const single = await readToolCatalog(client(() => ({ tools: [a, b] })));
  assert.equal(stableJson(paged), stableJson(single));
  const changed = await readToolCatalog(client(() => ({
    tools: [{ ...a, inputSchema: { type: "object", required: ["query"] } }, b],
  })));
  assert.notEqual(stableJson(single), stableJson(changed));
});

test("unexpected server, partial pages and inconsistent catalogs fail the observation", async () => {
  await assert.rejects(readToolCatalog(client(() => ({ tools: [] }), "other")), /Expected/);
  await assert.rejects(readToolCatalog(client(({ cursor }) => {
    if (cursor) throw new Error("Unavailable");
    return { tools: [], nextCursor: "next" };
  })), /Unavailable/);
  await assert.rejects(readToolCatalog(client(() => ({ tools: [], nextCursor: "next" }))), /cursor/);
  await assert.rejects(readToolCatalog(client(() => ({ tools: [{ name: "x" }, { name: "x" }] }))), /Duplicate/);
});
