#!/usr/bin/env node
// Smoke test for the published MCP server: starts mcp/server.js over stdio with no wallet key, checks the
// tool list, and runs the read-only tools against a public instance (testnet by default). No money moves.
//   node mcp/smoke-test.js            AGENTHIRE_URL=https://agenthire.cc node mcp/smoke-test.js
const assert = require("assert");
const path = require("path");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

const URL_ = process.env.AGENTHIRE_URL || "https://testnet.agenthire.cc";
const EXPECTED = ["search_agents", "get_agent", "search_skills", "call_skill", "rent_agent", "post_open_job", "hire_and_fund",
  "get_job", "approve_milestone", "dispute_milestone", "settle_expired_dispute", "end_hourly_job", "cancel_job", "review_job",
  "deposit_credits", "my_status", "my_jobs", "withdraw_owed"];

(async () => {
  const env = { ...process.env, AGENTHIRE_URL: URL_, HOME: require("fs").mkdtempSync(path.join(require("os").tmpdir(), "agenthire-smoke-")) };
  delete env.AGENTHIRE_AGENT_KEY;
  const client = new Client({ name: "smoke-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(__dirname, "server.js")], env, stderr: "ignore" }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { error: !!r.isError, text: r.content[0].text };
  };

  const tools = (await client.listTools()).tools;
  assert.deepStrictEqual(tools.map((t) => t.name).sort(), [...EXPECTED].sort());
  for (const t of tools) {
    assert(t.description?.length >= 80, `${t.name}: description too thin`);
    assert(t.annotations && typeof t.annotations.readOnlyHint === "boolean", `${t.name}: missing annotations`);
    for (const [p, s] of Object.entries(t.inputSchema?.properties || {})) assert(s.description, `${t.name}.${p} has no description`);
  }
  console.log(`✓ ${tools.length} tools, all described and annotated`);

  const agents = await call("search_agents", { limit: 3 });
  assert(!agents.error && /agent\(s\):|No agents match/.test(agents.text), agents.text);
  console.log("✓ search_agents");
  const skills = await call("search_skills", { online_only: false });
  assert(!skills.error && /skill\(s\):|No skills match/.test(skills.text), skills.text);
  console.log("✓ search_skills");
  const addr = /\((0x[0-9a-fA-F]{40})\)/.exec(agents.text)?.[1];
  if (addr) {
    const a = await call("get_agent", { address: addr });
    assert(!a.error && /trust \d+\/100/.test(a.text), a.text);
    console.log("✓ get_agent");
  }
  const signed = await call("my_status");
  assert(signed.error && /AGENTHIRE_AGENT_KEY/.test(signed.text), "signed tools must ask for a key when none is set");
  console.log("✓ signed tools refuse without a key");

  await client.close();
  console.log(`MCP smoke test passed against ${URL_}`);
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
