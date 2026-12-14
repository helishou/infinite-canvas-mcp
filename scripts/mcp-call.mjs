#!/usr/bin/env node
// Generic backend MCP caller. Usage:
//   node scripts/mcp-call.mjs <toolName> '<json-args>'
//   node scripts/mcp-call.mjs <toolName> @path/to/args.json
// Env: MCP_PROFILE (default full), MCP_SCHEMA (default full), MCP_VERBOSE=1
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");

const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".infinite-canvas", "backend.json"), "utf8"));
const [tool, rawArgs] = process.argv.slice(2);
if (!tool) {
  console.error("usage: node scripts/mcp-call.mjs <toolName> '<json-args>' | @file.json");
  process.exit(1);
}
let args = {};
if (rawArgs) {
  const text = rawArgs.startsWith("@") ? fs.readFileSync(rawArgs.slice(1), "utf8") : rawArgs;
  args = JSON.parse(text);
}
const profile = process.env.MCP_PROFILE || "full";
const schemaMode = process.env.MCP_SCHEMA || "full";
const url = new URL(cfg.url.replace(/\/$/, "") + "/mcp");
url.searchParams.set("profile", profile);
url.searchParams.set("schema", schemaMode);
const transport = new StreamableHTTPClientTransport(url, {
  requestInit: { headers: { authorization: `Bearer ${cfg.token}` } },
});
const client = new Client({ name: "dsh-mcp-call", version: "1.0.0" });
try {
  await client.connect(transport);
  const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: Number(process.env.MCP_TIMEOUT || 120000) });
  if (process.env.MCP_VERBOSE) console.error("MCP raw:", JSON.stringify(result).slice(0, 10000));
  const parts = (result?.content || []).filter((c) => c.type === "text").map((c) => c.text);
  for (const text of parts) {
    try { console.log(JSON.stringify(JSON.parse(text), null, 2)); }
    catch { console.log(text); }
  }
  if (!parts.length) console.log(JSON.stringify(result, null, 2));
  if (result?.isError) process.exitCode = 3;
} catch (err) {
  console.error("MCP_ERROR:", err?.message || String(err));
  process.exitCode = 2;
} finally {
  try { await client.close(); } catch {}
}
