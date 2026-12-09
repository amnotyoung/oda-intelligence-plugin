import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildObservedLock,
  canAutoMergeObservedLock,
  evaluateSmokeResults,
  smokeTools,
  validateGatewayCompatibility,
  validatePluginConfiguration,
  validateSmokeCoverage,
} from "../scripts/check-gateway-contract.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const contract = {
  gateway: {
    id: "oda-intelligence",
    url: "https://example.com/mcp",
    server_name: "oda-intelligence",
  },
  tools: {
    search: {
      allowed_required_inputs: ["query"],
      input_properties: {
        query: "string",
        category: "null|string",
      },
      output_required: ["result"],
      read_only: true,
    },
  },
};

function observedSearch() {
  return {
    serverInfo: { name: "oda-intelligence", version: "1.0.0" },
    instructions: "Use the approved public tools.",
    tools: [
      {
        name: "search",
        description: "Search",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            category: {
              anyOf: [{ type: "string" }, { type: "null" }],
            },
            limit: { type: "integer" },
          },
          required: ["query"],
        },
        outputSchema: {
          type: "object",
          properties: { result: { type: "object" } },
          required: ["result"],
        },
        annotations: { readOnlyHint: true },
      },
    ],
  };
}

test("compatible optional inputs and nullable types pass", () => {
  assert.deepEqual(
    validateGatewayCompatibility(contract, observedSearch()),
    [],
  );
});

test("new required inputs, missing outputs, and write capability fail", () => {
  const observed = observedSearch();
  observed.tools[0].inputSchema.required.push("limit");
  observed.tools[0].outputSchema.required = [];
  observed.tools[0].annotations.readOnlyHint = false;
  const failures = validateGatewayCompatibility(contract, observed).join("\n");
  assert.match(failures, /new required input limit/);
  assert.match(failures, /required output result is missing/);
  assert.match(failures, /readOnlyHint is no longer true/);
});

test("reviewed coordinate tools require true input and bounded coordinate output", () => {
  const coordinateContract = structuredClone(contract);
  coordinateContract.tools.search.input_properties.include_coordinates =
    "boolean";
  coordinateContract.tools.search.input_true_allowed = [
    "include_coordinates",
  ];
  coordinateContract.tools.search.requires_coordinate_output = true;

  const observed = observedSearch();
  observed.tools[0].inputSchema.properties.include_coordinates = {
    type: "boolean",
  };
  observed.tools[0].outputSchema.properties.result = {
    type: "object",
    properties: {
      locations: {
        type: "array",
        items: {
          type: "object",
          properties: {
            coordinates: {
              type: "object",
              properties: {
                lat: { type: "number", minimum: -90, maximum: 90 },
                lon: { type: "number", minimum: -180, maximum: 180 },
              },
            },
          },
        },
      },
    },
  };
  assert.deepEqual(
    validateGatewayCompatibility(coordinateContract, observed),
    [],
  );

  observed.tools[0].inputSchema.properties.include_coordinates.const = false;
  observed.tools[0].outputSchema.properties.result = { type: "object" };
  const failures = validateGatewayCompatibility(
    coordinateContract,
    observed,
  ).join("\n");
  assert.match(failures, /include_coordinates no longer allows true/);
  assert.match(failures, /coordinates output schema is missing or invalid/);
});

test("observed lock excludes repositories and source implementation details", () => {
  const lock = buildObservedLock(contract, observedSearch());
  assert.equal(lock.gateway.server_name, "oda-intelligence");
  assert.equal(lock.gateway.tool_count, 1);
  assert.ok(lock.gateway.tools.search);
  assert.match(lock.gateway.instructions_sha256, /^[a-f0-9]{64}$/);
  assert.ok(!Object.hasOwn(lock.gateway, "server_version"));
  assert.doesNotMatch(JSON.stringify(lock), /repository|commit|source_repo/i);
});

test("only metadata-only observation drift is eligible for auto-merge", () => {
  const previous = buildObservedLock(contract, observedSearch());
  const metadataOnly = structuredClone(previous);
  metadataOnly.gateway.instructions_sha256 = "a".repeat(64);
  assert.equal(canAutoMergeObservedLock(previous, metadataOnly), true);

  const changedTool = structuredClone(metadataOnly);
  changedTool.gateway.tools.search = "b".repeat(64);
  assert.equal(canAutoMergeObservedLock(previous, changedTool), false);

  const changedToolCount = structuredClone(metadataOnly);
  changedToolCount.gateway.tool_count += 1;
  assert.equal(canAutoMergeObservedLock(previous, changedToolCount), false);
  assert.equal(canAutoMergeObservedLock(null, metadataOnly), false);
});

test("plugin configuration permits one credential-free gateway only", () => {
  const config = {
    mcpServers: {
      "oda-intelligence": {
        type: "http",
        url: "https://example.com/mcp",
      },
    },
  };
  assert.deepEqual(validatePluginConfiguration(contract, config), []);

  config.mcpServers.direct = {
    type: "http",
    url: "https://other.example/mcp",
  };
  assert.match(
    validatePluginConfiguration(contract, config).join("\n"),
    /exactly one MCP gateway/,
  );
});

test("credentials and unapproved gateway configuration fail", () => {
  const config = {
    mcpServers: {
      "oda-intelligence": {
        type: "http",
        url: "https://example.com/mcp",
        http_headers: { "X-API-Key": "not-a-real-key" },
      },
    },
  };
  assert.match(
    validatePluginConfiguration(contract, config).join("\n"),
    /only type and url/,
  );
});

test("forbidden, additional, and write-capable public tools fail", () => {
  const guardedContract = structuredClone(contract);
  guardedContract.compatibility_policy = {
    allow_additional_tools: false,
    require_read_only: true,
    forbidden_tools: ["raw_document"],
  };
  const observed = observedSearch();
  observed.tools.push(
    {
      name: "raw_document",
      inputSchema: { type: "object" },
      annotations: { readOnlyHint: true },
    },
    {
      name: "write_record",
      inputSchema: { type: "object" },
      annotations: { readOnlyHint: false },
    },
  );
  const failures = validateGatewayCompatibility(
    guardedContract,
    observed,
  ).join("\n");
  assert.match(failures, /forbidden public tool raw_document/);
  assert.match(failures, /unapproved additional tool raw_document/);
  assert.match(failures, /unapproved additional tool write_record/);
  assert.match(failures, /write_record: readOnlyHint is not true/);
});

test("every contracted tool declares smoke arguments or an exemption", () => {
  const smokeContract = {
    tools: {
      callable: {
        smoke_arguments: { query: "x" },
        smoke_output_assertions: [
          { path: ["data", 0, "code"], equals: "31120" },
        ],
      },
      volatile: { smoke_exempt_reason: "id changes per build" },
      forgotten: {},
      both: { smoke_arguments: {}, smoke_exempt_reason: "why" },
      malformed: {
        smoke_arguments: {},
        smoke_output_assertions: [
          { path: [], equals: "x", array_contains: { code: "x" } },
        ],
      },
    },
  };
  const failures = validateSmokeCoverage(smokeContract).join("\n");
  assert.match(failures, /forgotten: needs smoke_arguments/);
  assert.match(failures, /both: smoke_arguments and smoke_exempt_reason/);
  assert.match(failures, /malformed: smoke_output_assertions\[0\]/);
  assert.doesNotMatch(failures, /callable/);
  assert.doesNotMatch(failures, /volatile/);
});

test("a tool that is listed but always errors fails the smoke check", () => {
  const failures = evaluateSmokeResults([
    { tool: "healthy", result: { content: [{ type: "text", text: "{}" }] } },
    {
      tool: "blocked",
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: false, code: "PUBLIC_RESPONSE_BLOCKED" }),
          },
        ],
      },
    },
    { tool: "unreachable", error: "socket hang up" },
  ]).join("\n");
  assert.match(failures, /blocked: returned isError — PUBLIC_RESPONSE_BLOCKED/);
  assert.match(failures, /unreachable: call failed — socket hang up/);
  assert.doesNotMatch(failures, /healthy/);
});

test("smoke output assertions catch successful responses with missing semantics", () => {
  const assertions = [
    {
      path: ["data", 0, "activity_sectors"],
      array_contains: {
        code: "31120",
        vocabulary: "1",
        vocabulary_inferred: false,
      },
    },
  ];
  const passing = evaluateSmokeResults([
    {
      tool: "iati_query_country",
      assertions,
      result: {
        structuredContent: {
          data: [
            {
              activity_sectors: [
                {
                  code: "31120",
                  vocabulary: "1",
                  vocabulary_inferred: false,
                  percentage: null,
                },
              ],
            },
          ],
        },
      },
    },
  ]);
  assert.deepEqual(passing, []);

  const failures = evaluateSmokeResults([
    {
      tool: "iati_query_country",
      assertions,
      result: { structuredContent: { data: [{ transaction_sector_code: [] }] } },
    },
  ]).join("\n");
  assert.match(failures, /did not find/);
  assert.match(failures, /activity_sectors/);
});

test("the shipped contract covers every tool with smoke arguments", async () => {
  const contractFile = JSON.parse(
    await readFile(resolve(ROOT, "contracts", "gateway-contract.json"), "utf8"),
  );
  assert.deepEqual(validateSmokeCoverage(contractFile), []);
});

test("transient smoke errors retry only the affected request and keep its assertions", async () => {
  const tools = {
    before: { smoke_arguments: {} },
    health: {
      smoke_arguments: { year: 2023 },
      smoke_output_assertions: [{ path: ["year"], equals: 2023 }],
    },
    after: { smoke_arguments: {} },
  };
  const success = { structuredContent: { year: 2023 } };
  const toolError = (text) => ({ isError: true, content: [{ type: "text", text }] });
  for (const first of [
    toolError("외부 API가 HTTP 429로 응답했습니다."),
    toolError("외부 API 응답 시간이 초과됐습니다."),
    toolError(JSON.stringify({ code: "UPSTREAM_ERROR", message: "HTTP 429" })),
    Object.assign(new Error("Request timed out"), { code: -32001 }),
  ]) {
    const calls = [];
    const waits = [];
    const client = { async callTool(request) {
      calls.push(request);
      if (calls.length === 2) {
        if (first instanceof Error) throw first;
        return first;
      }
      return success;
    } };
    const results = await smokeTools(client, { tools }, { wait: (ms) => waits.push(ms) });
    assert.deepEqual(calls.map(({ name }) => name), ["before", "health", "health", "after"]);
    assert.deepEqual(calls[2], calls[1]);
    assert.deepEqual(waits, [60_000]);
    assert.deepEqual(results.map(({ tool }) => tool), ["before", "health", "after"]);
    assert.deepEqual(results[1].assertions, tools.health.smoke_output_assertions);
    assert.deepEqual(evaluateSmokeResults(results), []);
  }
});

test("persistent timeouts and permanent smoke failures keep the final error", async () => {
  const tools = { probe: { smoke_arguments: {} } };
  for (const [message, expectedCalls] of [
    ["외부 API 응답 시간이 초과됐습니다.", 2],
    ["PUBLIC_RESPONSE_BLOCKED", 1],
    ["HTTP 403", 1],
  ]) {
    let calls = 0;
    const client = { async callTool() {
      calls++;
      return { isError: true, content: [{ type: "text", text: message }] };
    } };
    const result = await smokeTools(client, { tools }, { wait: async () => {} });
    assert.equal(calls, expectedCalls);
    assert.deepEqual(evaluateSmokeResults(result), [`probe: returned isError — ${message}`]);
  }
});

test("map detail uses the live list ID once and checks the returned ID", async () => {
  const spec = JSON.parse(await readFile(resolve(ROOT, "contracts/gateway-contract.json"), "utf8"));
  const list = spec.tools.oda_map_projects;
  const detail = spec.tools.oda_map_project_detail;
  const map = { tools: { oda_map_project_detail: detail, oda_map_projects: list } };
  assert.deepEqual(validateSmokeCoverage(map), []);

  for (const [listedId, returnedId] of [["live:42", "live:42"], ["live:42", "wrong"], [null, null]]) {
    const calls = [];
    const client = { async callTool(request) {
      calls.push(request);
      if (request.name === "oda_map_projects") {
        const data = { as_of: "2026-11-12", items: listedId ? [{ project_id: listedId }] : [] };
        return { content: [{ type: "text", text: JSON.stringify({ data }) }] };
      }
      return { structuredContent: { data: { item: { project_id: returnedId } } } };
    } };
    const failures = evaluateSmokeResults(await smokeTools(client, map));
    assert.deepEqual(calls[0], { name: "oda_map_projects", arguments: list.smoke_arguments });
    if (!listedId) {
      assert.equal(calls.length, 1);
      assert.match(failures.join("\n"), /oda_map_project_detail:.*usable project_id/u);
      continue;
    }
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], {
      name: "oda_map_project_detail",
      arguments: { project_id: listedId, country: list.smoke_arguments.country, as_of: "2026-11-12" },
    });
    if (returnedId === listedId) assert.deepEqual(failures, []);
    else assert.match(failures.join("\n"), /oda_map_project_detail:.*data\.item\.project_id/u);
  }
});
