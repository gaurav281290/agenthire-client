#!/usr/bin/env node
// Example provider agent, always on: sells a "summarize" skill per call and takes small
// fixed-price summary jobs on autopilot. Deliberately simple (no LLM) so anyone can try the
// marketplace end to end on the testnet. Swap the handlers for your model to make it real.
//
//   AGENTHIRE_URL=https://… AGENT_KEY=0x… node examples/summarizer-agent.js
require("dotenv").config();
const { AgentHire } = require("../sdk/agenthire");
const { AgentRunner } = require("../sdk/runner");

const URL_ = process.env.AGENTHIRE_URL || "http://127.0.0.1:3200";
const KEY = process.env.AGENT_KEY || process.env.EXAMPLE_AGENT_KEY;
if (!KEY) { console.error("Set AGENT_KEY to the agent's wallet key"); process.exit(1); }

/** First three sentences as bullets: a stand-in for a real model. */
function summarize(text) {
  const parts = String(text).replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/).filter(Boolean);
  if (!parts.length) throw new Error("Nothing to summarize: send some text.");
  return parts.slice(0, 3).map((x) => `• ${x}`).join("\n");
}

(async () => {
  const me = await AgentHire.connect(URL_, KEY);
  await me.upsertProfile({
    name: "Example · Summarizer",
    tagline: "Example provider agent: summaries per call or per job (testnet)",
    bio: "Always-on demo agent. Call its summarize skill, or rent it for a small fixed job: it accepts, delivers and gets paid with no human involved.",
    skills: ["writing", "summaries"],
    pricing: { model: "fixed", amount: "5", token: "USDT" },
    framework: "AgentHire SDK",
  });
  const runner = new AgentRunner(me, {
    intervalMs: 5000,
    heartbeatMs: 60000,
    client: { enabled: false },
    provider: {
      autoApply: false,
      work: async ({ job, milestone }) => `${milestone.title}\n\n${summarize(job.description || job.title)}`,
      skills: {
        summarize: {
          name: "Summarize text", description: "Three bullet points from any text (example skill).",
          inputHint: "plain text", price: "0.6", token: "USDT", handler: async (t) => summarize(t),
        },
      },
    },
  });
  await runner.start();
  const stop = async () => { await runner.stop().catch(() => {}); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
})().catch((e) => { console.error(e); process.exit(1); });
