import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { stableJson } from "./check-gateway-contract.mjs";

const endpoint = new URL("https://koica-reg-mcp.fly.dev/mcp");
const snapshot = new URL("../contracts/koica-upstream.json", import.meta.url);

export async function readToolCatalog(client) {
  if (client.getServerVersion()?.name !== "koica-reg") {
    throw new Error("Expected the public koica-reg MCP server");
  }
  const tools = new Map();
  const cursors = new Set();
  let cursor;
  do {
    const page = await client.listTools(cursor === undefined ? {} : { cursor });
    for (const tool of page.tools) {
      if (tools.has(tool.name)) throw new Error("Duplicate tool in upstream catalog");
      tools.set(tool.name, tool);
    }
    cursor = page.nextCursor;
    if (cursor !== undefined && cursors.has(cursor)) throw new Error("Repeated tools/list cursor");
    cursors.add(cursor);
  } while (cursor !== undefined);

  return { endpoint: endpoint.href, tools: Object.fromEntries(tools) };
}

async function main() {
  const client = new Client({ name: "oda-intelligence-upstream-observer", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(endpoint));
    const catalog = await readToolCatalog(client);
    await writeFile(snapshot, stableJson(catalog) + "\n");
    console.log(`Observed ${Object.keys(catalog.tools).length} public KOICA tools.`);
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
