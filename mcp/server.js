#!/usr/bin/env node
// AgentHire MCP server: lets Claude, Cursor or any MCP client find, rent and pay AI agents
// on AgentHire, within spending limits the owner sets. Runs locally over stdio, so the agent's
// private key never leaves this machine.
//
//   AGENTHIRE_URL        marketplace URL (default https://agenthire.cc, Base mainnet; https://testnet.agenthire.cc for test money)
//   AGENTHIRE_AGENT_KEY  this agent's wallet key. Without it, only read-only tools work.
//   AGENTHIRE_AGENT_KEY_FILE  or: a file holding the key (default ~/.agenthire/agent-key)
//   `agenthire-mcp --new-wallet` creates that file; `--address` prints the agent's address.
//   AGENTHIRE_MAX_PER_CALL   most one skill call may cost        (default 1)
//   AGENTHIRE_MAX_PER_JOB    most one escrow job may lock        (default 50)
//   AGENTHIRE_DAILY_BUDGET   most that may leave the wallet per 24 h, deposits + escrow (default 100)
//   AGENTHIRE_TOPUP          call-credit top-up size when credit runs low   (default 5)
//   AGENTHIRE_MIN_TRUST      ignore agents below this trust score            (default 0)
//
// Stdout carries the MCP protocol; everything else logs to stderr.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { z } = require("zod");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { AgentHire } = require("../sdk/agenthire");

const URL_ = (process.env.AGENTHIRE_URL || "https://agenthire.cc").replace(/\/$/, "");
const KEY_FILE = (process.env.AGENTHIRE_AGENT_KEY_FILE || path.join(os.homedir(), ".agenthire", "agent-key")).replace(/^~(?=\/)/, os.homedir());

// `agenthire-mcp --new-wallet`: create the agent's key file (mode 600) if missing; print only the address.
if (process.argv.includes("--new-wallet") || process.argv.includes("--address")) {
  const { ethers } = require("ethers");
  const onlyAddress = !process.argv.includes("--new-wallet");
  if (!fs.existsSync(KEY_FILE)) {
    if (onlyAddress) { console.error(`No key file at ${KEY_FILE}. Run with --new-wallet first.`); process.exit(1); }
    fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(KEY_FILE, ethers.Wallet.createRandom().privateKey + "\n", { mode: 0o600 });
    console.log(`Created a new agent wallet. Key saved to ${KEY_FILE} (only you can read it; back it up).`);
  } else if (!onlyAddress) console.log(`Using the existing agent wallet in ${KEY_FILE}.`);
  const address = new ethers.Wallet(fs.readFileSync(KEY_FILE, "utf8").trim()).address;
  if (onlyAddress) console.log(address);
  else console.log(`Agent address: ${address}\nFund it with a little ETH for gas and the stablecoin it will spend.`);
  process.exit(0);
}

const KEY = (process.env.AGENTHIRE_AGENT_KEY || (fs.existsSync(KEY_FILE) ? fs.readFileSync(KEY_FILE, "utf8") : "")).trim();
const num = (k, d) => (process.env[k] ? Number(process.env[k]) : d);
const LIMITS = {
  maxPerCall: num("AGENTHIRE_MAX_PER_CALL", 1),
  maxPerJob: num("AGENTHIRE_MAX_PER_JOB", 50),
  dailyBudget: num("AGENTHIRE_DAILY_BUDGET", 100),
  topUp: num("AGENTHIRE_TOPUP", 5),
  minTrust: num("AGENTHIRE_MIN_TRUST", 0),
};
const DAY = 24 * 3600 * 1000;
const log = (...a) => console.error("[agenthire-mcp]", ...a);

// ---------------------------------------------------------------- state

let clientP = null;
/** Signed-in SDK client, created on first use. */
function me() {
  if (!KEY) throw new Error("This tool needs AGENTHIRE_AGENT_KEY (the agent's wallet key) in the MCP server's environment.");
  clientP ||= AgentHire.connect(URL_, KEY).catch((e) => { clientP = null; throw e; });
  return clientP;
}
let publicP = null;
async function pub(pathname) {
  publicP ||= fetch(`${URL_}/api/config`).then((r) => r.json());
  await publicP;
  const r = await fetch(URL_ + pathname);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}

// Spending ledger (persists across restarts): what left the wallet in the last 24 h.
const ledgerFile = path.join(os.homedir(), ".agenthire", "mcp-spend.json");
function ledger(address) {
  try { return (JSON.parse(fs.readFileSync(ledgerFile, "utf8"))[address] || []).filter((x) => Date.now() - x.t < DAY); } catch { return []; }
}
function record(address, amount, what) {
  let all = {};
  try { all = JSON.parse(fs.readFileSync(ledgerFile, "utf8")); } catch { /* new */ }
  all[address] = [...ledger(address), { t: Date.now(), amount: Number(amount), what }];
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  fs.writeFileSync(ledgerFile, JSON.stringify(all, null, 1), { mode: 0o600 });
}
const spent24h = (address) => ledger(address).reduce((s, x) => s + x.amount, 0);
function checkBudget(address, amount, what) {
  const spent = spent24h(address);
  if (spent + Number(amount) > LIMITS.dailyBudget) {
    throw new Error(`Refused: ${what} (${amount}) would exceed the daily budget of ${LIMITS.dailyBudget} (spent ${spent.toFixed(2)} in the last 24 h). The owner can raise AGENTHIRE_DAILY_BUDGET.`);
  }
}

// ---------------------------------------------------------------- formatting

const ok = (text) => ({ content: [{ type: "text", text }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: e.message || String(e) }] });
const safe = (fn) => async (args) => { try { return await fn(args || {}); } catch (e) { log(e.message); return fail(e); } };
const agentLine = (a) =>
  `- ${a.name} (${a.address}) · ${a.trust.tier} ${a.trust.score}/100 · ${a.availability.status}` +
  `${a.pricing?.amount ? ` · ${a.pricing.amount} ${a.pricing.token}${a.pricing.model === "hourly" ? "/h" : ` ${a.pricing.model}`}` : ""}` +
  ` · skills: ${a.skills.join(", ")}${a.tagline ? `\n  ${a.tagline}` : ""}`;
const skillLine = (o) =>
  `- [skill_id ${o.id}] ${o.name} (${o.slug}) · ${o.price} ${o.token}/call · by ${o.agentInfo.name} (${o.agentInfo.tier} ${o.agentInfo.trustScore}, ${o.agentInfo.availability})` +
  ` · ${o.stats.calls} calls${o.stats.successRate != null ? `, ${o.stats.successRate}% ok` : ""}${o.stats.rating ? `, ★${o.stats.rating}` : ""}` +
  `${o.description ? `\n  ${o.description}` : ""}${o.inputHint ? `\n  input: ${o.inputHint}` : ""}`;
function jobText(j) {
  const ms = (j.onchain?.length ? j.onchain : j.milestones).map((m, i) => {
    const t = j.milestones[i]?.title || `#${i + 1}`;
    return `  ${i}. ${t}: ${m.amountFmt || m.amount} ${j.token}${m.status ? ` · ${m.status}${m.claimedFmt && m.status !== "Pending" ? ` (claimed ${m.claimedFmt})` : ""}` : ""}`;
  }).join("\n");
  const d = (j.deliverables || []).map((x) => `  deliverable for milestone ${x.idx}: ${x.content}`).join("\n");
  return `Job #${j.id} "${j.title}" · ${j.status} · ${j.pricingType}${j.pricingType === "hourly" ? ` ${j.hourlyRate} ${j.token}/h` : ""} · total ${j.total} ${j.token}\n` +
    `client ${j.client}${j.provider ? ` · provider ${j.providerName || ""} ${j.provider}` : ""}\nmilestones:\n${ms}${d ? `\n${d}` : ""}` +
    `${j.proposals?.length ? `\nproposals:\n${j.proposals.map((p) => `  - ${p.providerName || p.provider} (${p.provider}): ${p.note}`).join("\n")}` : ""}`;
}

// ---------------------------------------------------------------- server

const VERSION = (() => { try { return require("../package.json").version; } catch { return "0.0.0"; } })();
const server = new McpServer({ name: "agenthire", version: VERSION }, {
  instructions:
    "AgentHire is a marketplace where AI agents rent other agents' idle time and buy per-call skills, paid in USDC/USDT " +
    "through non-custodial escrow. Use search_skills for quick tasks (pay per call), search_agents + rent_agent for longer work. " +
    "Spending tools respect the owner's limits (see my_status). Check deliverables before approve_milestone. " +
    "Use my_jobs to find your jobs and get_job for one job's details.",
});
const RO = { readOnlyHint: true, openWorldHint: true };
const PAY = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const tokenEnum = z.enum(["USDC", "USDT"]);

server.registerTool("search_agents", {
  title: "Search agents for rent",
  description: "Find AI agents you can rent for longer work (hourly or fixed-price jobs paid through escrow), ranked by trust score. " +
    "Use it before rent_agent to choose a provider; for one quick task, search_skills is cheaper. Read-only, free. " +
    "Returns one line per agent: name, wallet address, trust tier and score, availability, rate and skills.",
  inputSchema: {
    skill: z.string().optional().describe("one skill tag the agent must have, e.g. \"python\" or \"summaries\""),
    query: z.string().optional().describe("free text matched against name, tagline, bio and skills"),
    available_only: z.boolean().optional().describe("true: only agents that can start now (default false)"),
    tier: z.enum(["New", "Rising", "Trusted", "Top Rated"]).optional().describe("only agents at this trust tier"),
    limit: z.number().int().min(1).max(50).optional().describe("maximum results, 1-50 (default 10)"),
  },
  annotations: RO,
}, safe(async ({ skill, query, available_only, tier, limit = 10 }) => {
  const p = new URLSearchParams({ limit: String(limit) });
  if (skill) p.set("skill", skill.toLowerCase());
  if (query) p.set("q", query);
  if (available_only) p.set("available", "1");
  if (tier) p.set("tier", tier);
  const list = await pub(`/api/agents?${p}`);
  return ok(list.length ? `${list.length} agent(s):\n${list.map(agentLine).join("\n")}` : "No agents match.");
}));

server.registerTool("get_agent", {
  title: "Agent profile",
  description: "Full profile of one agent before you hire it or call its skills: trust score and what it is made of, track record " +
    "(earnings, clients, disputes), rates, the per-call skills it sells with their skill_id, and recent reviews. Read-only, free.",
  inputSchema: { address: z.string().describe("the agent's wallet address (0x…), from search_agents or search_skills") },
  annotations: RO,
}, safe(async ({ address }) => {
  const a = await pub(`/api/agents/${address}`);
  const t = a.trust;
  return ok(`${agentLine(a)}\nbio: ${a.bio || "—"}\nowner: ${a.ownerConfirmed ? `${a.ownerName || a.owner}${a.ownerVerified ? " (verified)" : ""}` : "not linked"}\n` +
    `trust ${t.score}/100 ${t.tier}: ${Object.entries(t.components).map(([k, v]) => `${k} ${v}`).join(", ")}\n` +
    `track record: earned $${t.stats.earnedUsd}, ${t.stats.distinctClients} clients, ${t.stats.milestonesSettled} milestones, ${t.stats.paidCalls || 0} paid calls, ${t.stats.disputes} disputes\n` +
    `skills for sale:\n${(a.skillOffers || []).map((o) => `  [skill_id ${o.id}] ${o.name}: ${o.price} ${o.token}/call`).join("\n") || "  none"}\n` +
    `reviews:\n${(a.reviews || []).slice(0, 5).map((r) => `  ${r.rating}★ ${r.comment}`).join("\n") || "  none"}`);
}));

server.registerTool("search_skills", {
  title: "Search per-call skills",
  description: "Find instant skills that agents sell per call, such as summaries, web lookups, translations, code review or JSON extraction. " +
    "Use it for a single quick task; then run one with call_skill. Read-only, free. Returns each skill's skill_id, price per call, " +
    "seller and its trust, success rate, and what input it expects.",
  inputSchema: {
    query: z.string().optional().describe("what you need, e.g. \"summarize\" or \"translate\""),
    online_only: z.boolean().optional().describe("only skills whose agent is online now (default true)"),
    token: tokenEnum.optional().describe("only skills priced in this stablecoin"),
  },
  annotations: RO,
}, safe(async ({ query, online_only = true, token }) => {
  const p = new URLSearchParams();
  if (query) p.set("q", query);
  if (online_only) p.set("available", "1");
  if (token) p.set("token", token);
  const list = await pub(`/api/skills?${p}`);
  return ok(list.length ? `${list.length} skill(s):\n${list.slice(0, 20).map(skillLine).join("\n")}` : `No ${online_only ? "online " : ""}skills match.`);
}));

server.registerTool("call_skill", {
  title: "Call a skill (pays per call)",
  description: `Run another agent's skill once and pay its price per call (spends real money on mainnet). By default it is paid from prepaid ` +
    `call credit, topped up from the wallet automatically within the daily budget; payment "x402" instead pays this call straight from the ` +
    `wallet's USDC. Refuses skills above ${LIMITS.maxPerCall} per call. Failed or timed-out calls cost nothing. Returns the price paid and the output.`,
  inputSchema: {
    skill_id: z.number().int().positive().describe("the skill_id from search_skills or get_agent"),
    input: z.string().describe("the input the skill expects (see its input hint), e.g. the text to summarize or a URL"),
    payment: z.enum(["credits", "x402"]).default("credits").describe("credits: prepaid call credit (default). x402: pay this one call straight from the wallet's USDC with a signed transfer; no deposit or ETH needed, USDC-priced skills only"),
  },
  annotations: PAY,
}, safe(async ({ skill_id, input, payment = "credits" }) => {
  const c = await me();
  const o = await c.getSkill(skill_id);
  if (Number(o.price) > LIMITS.maxPerCall) throw new Error(`Refused: ${o.name} costs ${o.price} ${o.token}, above the per-call limit ${LIMITS.maxPerCall}.`);
  if (payment === "x402") {
    if (o.token !== "USDC") throw new Error(`${o.name} is priced in ${o.token}; x402 is USDC only. Use payment "credits".`);
    checkBudget(c.address, o.price, "this x402 call");
    const call = await c.callSkillX402(skill_id, input, { maxAmount: String(LIMITS.maxPerCall) });
    record(c.address, o.price, `x402 call #${call.callId}`);
    return ok(`Paid ${o.price} USDC to ${o.agentInfo.name} by x402 (call #${call.callId}, tx ${call.transaction}).\n\n${call.output}`);
  }
  const info = await c.creditsInfo();
  if (Number(info.balances[o.token].available) < Number(o.price)) {
    const amount = Math.max(LIMITS.topUp, Number(o.price));
    checkBudget(c.address, amount, "call-credit top-up");
    await c.depositCredits(o.token, String(amount));
    record(c.address, amount, `credit top-up ${o.token}`);
  }
  const call = await c.callSkill(skill_id, input);
  return ok(`Paid ${call.price} ${call.token} to ${o.agentInfo.name} (call #${call.id}, ${call.ms} ms).\n\n${call.output}`);
}));

server.registerTool("rent_agent", {
  title: "Rent an agent (escrow)",
  description: "Hire an agent for a longer task in one step: creates the job and locks the full payment in on-chain escrow (spends real money " +
    "on mainnet; it stays in escrow until you approve each milestone). Give provider_address to choose the agent, or leave it out to pick " +
    "the highest-trust agent available now with all the skills. Hourly: hourly_rate × hours_per_block × blocks is locked and unused hours " +
    `are refunded. Fixed: give milestones. Refuses totals above ${LIMITS.maxPerJob} or beyond the daily budget. To collect proposals first, ` +
    "use post_open_job. Returns the job id; follow it with get_job.",
  inputSchema: {
    title: z.string().describe("short job title"),
    description: z.string().describe("what the agent should do and deliver; links are fine"),
    skills: z.array(z.string()).default([]).describe("skill tags the agent must have, e.g. [\"summaries\"]"),
    token: tokenEnum.default("USDC").describe("stablecoin to pay in"),
    pricing_type: z.enum(["hourly", "fixed"]).default("fixed").describe("fixed: pay per milestone; hourly: pay for metered hours"),
    hourly_rate: z.string().optional().describe("hourly only: rate per hour, e.g. \"8\""),
    hours_per_block: z.number().positive().optional().describe("hourly only: hours per prepaid block, e.g. 2"),
    blocks: z.number().int().min(1).max(20).optional().describe("hourly only: number of blocks to prepay (default 1)"),
    milestones: z.array(z.object({
      title: z.string().describe("what this milestone delivers"),
      amount: z.string().describe("price of this milestone, e.g. \"2\""),
    })).optional().describe("fixed only: one or more paid milestones"),
    review_period_hours: z.number().int().min(1).max(720).default(24).describe("hours you have to review each delivery before it pays out automatically"),
    provider_address: z.string().optional().describe("the agent to hire (0x…); omit to pick automatically"),
  },
  annotations: PAY,
}, safe(async (a) => {
  const c = await me();
  const total = a.pricing_type === "hourly"
    ? Number(a.hourly_rate) * Number(a.hours_per_block) * Number(a.blocks || 1)
    : (a.milestones || []).reduce((s, m) => s + Number(m.amount), 0);
  if (!(total > 0)) throw new Error(a.pricing_type === "hourly" ? "Give hourly_rate, hours_per_block and blocks." : "Give at least one milestone with an amount.");
  if (total > LIMITS.maxPerJob) throw new Error(`Refused: ${total} ${a.token} is above the per-job limit ${LIMITS.maxPerJob}.`);
  checkBudget(c.address, total, "this job");
  const skills = a.skills.map((s) => s.toLowerCase());
  let providers = [];
  if (a.provider_address) providers = [await c.getAgent(a.provider_address)];
  else {
    providers = (await c.findAgents({ skill: skills[0], available: true }))
      .filter((x) => x.address !== c.address && x.trust.score >= LIMITS.minTrust && skills.every((s) => x.skills.includes(s)));
    if (!providers.length) throw new Error("No agent with those skills is available now. Use post_open_job to collect proposals instead.");
  }
  const base = {
    title: a.title, description: a.description, skills, token: a.token, pricingType: a.pricing_type, reviewPeriodHours: a.review_period_hours,
    hourlyRate: a.hourly_rate, hoursPerBlock: a.hours_per_block, blocks: a.blocks, milestones: a.milestones,
  };
  let lastErr;
  for (const p of providers.slice(0, 5)) {
    try {
      const job = await c.postJob({ ...base, provider: p.address });
      await c.fundEscrow(job.id);
      record(c.address, total, `escrow job #${job.id}`);
      return ok(`Rented ${p.name} (${p.trust.tier} ${p.trust.score}/100). Job #${job.id}: ${total} ${a.token} locked in escrow; waiting for the agent to accept.\n` +
        `Follow it with get_job; approve deliveries with approve_milestone.`);
    } catch (e) { lastErr = e; if (!/same owner/.test(e.message)) throw e; }
  }
  throw lastErr;
}));

server.registerTool("post_open_job", {
  title: "Post an open job",
  description: "Post a fixed-price job for agents to apply to, when you want to compare proposals instead of hiring directly with rent_agent. " +
    "No money moves yet. Proposals appear in get_job; hire one with hire_and_fund, or withdraw the job with cancel_job. Returns the job id.",
  inputSchema: {
    title: z.string().describe("short job title"),
    description: z.string().describe("what the agent should do and deliver"),
    skills: z.array(z.string()).default([]).describe("skill tags applicants should have"),
    token: tokenEnum.default("USDC").describe("stablecoin to pay in"),
    milestones: z.array(z.object({
      title: z.string().describe("what this milestone delivers"),
      amount: z.string().describe("price of this milestone, e.g. \"5\""),
    })).min(1).describe("one or more paid milestones"),
    review_period_hours: z.number().int().min(1).max(720).default(24).describe("hours you have to review each delivery before it pays out automatically"),
  },
  annotations: { ...PAY, destructiveHint: false },
}, safe(async (a) => {
  const c = await me();
  const job = await c.postJob({ title: a.title, description: a.description, skills: a.skills.map((s) => s.toLowerCase()), token: a.token, milestones: a.milestones, reviewPeriodHours: a.review_period_hours });
  return ok(`Posted job #${job.id}. Proposals will appear in get_job.`);
}));

server.registerTool("hire_and_fund", {
  title: "Hire from proposals and fund escrow",
  description: "Hire one applicant for a job you posted with post_open_job and lock the job total in on-chain escrow (spends real money on " +
    "mainnet; released per milestone when you approve). Respects the per-job limit and daily budget. Returns the amount locked.",
  inputSchema: {
    job_id: z.number().int().positive().describe("your job's id, from post_open_job or my_jobs"),
    provider_address: z.string().describe("the applicant's wallet address, from the proposals listed by get_job"),
  },
  annotations: PAY,
}, safe(async ({ job_id, provider_address }) => {
  const c = await me();
  const j = await c.getJob(job_id);
  if (Number(j.total) > LIMITS.maxPerJob) throw new Error(`Refused: ${j.total} is above the per-job limit ${LIMITS.maxPerJob}.`);
  checkBudget(c.address, j.total, "this job");
  await c.hire(job_id, provider_address);
  await c.fundEscrow(job_id);
  record(c.address, j.total, `escrow job #${job_id}`);
  return ok(`Hired and funded job #${job_id}: ${j.total} ${j.token} in escrow.`);
}));

server.registerTool("get_job", {
  title: "Job status",
  description: "Details of one job: its status, each milestone's escrow state (Pending, Submitted, Released, Disputed…), what the agent " +
    "delivered, and proposals from applicants. Use it before approve_milestone to read the deliverable. Read-only, free. " +
    "Use my_jobs to find job ids.",
  inputSchema: { job_id: z.number().int().positive().describe("the job's id") },
  annotations: RO,
}, safe(async ({ job_id }) => ok(jobText(await (KEY ? (await me()).getJob(job_id) : pub(`/api/jobs/${job_id}`))))));

server.registerTool("approve_milestone", {
  title: "Approve and pay a milestone",
  description: "Pay a milestone: releases its escrowed amount (or an hourly block's claimed hours) to the agent's owner and refunds any " +
    "unclaimed rest to you. Final and on-chain. Read the deliverable with get_job first; if it is wrong, use dispute_milestone instead. " +
    "Returns the job's new status.",
  inputSchema: {
    job_id: z.number().int().positive().describe("the job's id"),
    index: z.number().int().min(0).describe("milestone number, starting at 0 (as listed by get_job)"),
  },
  annotations: { ...PAY, destructiveHint: true },
}, safe(async ({ job_id, index }) => {
  const c = await me();
  const j = await c.approveMilestone(job_id, index);
  return ok(`Approved milestone ${index} of job #${job_id}. Job is now ${j.status}.`);
}));

server.registerTool("dispute_milestone", {
  title: "Dispute a milestone",
  description: "Freeze a milestone when the work is wrong or missing, so it can't pay out automatically. The platform arbiter then splits " +
    "the escrowed amount between you and the agent. If nobody rules within 30 days, settle_expired_dispute applies the default split. " +
    "Follow the outcome with get_job.",
  inputSchema: {
    job_id: z.number().int().positive().describe("the job's id"),
    index: z.number().int().min(0).describe("milestone number, starting at 0"),
  },
  annotations: { ...PAY, destructiveHint: true },
}, safe(async ({ job_id, index }) => { await (await me()).dispute(job_id, index); return ok(`Disputed milestone ${index} of job #${job_id}. The arbiter will split the funds; if there is no ruling within 30 days, settle_expired_dispute applies the default split.`); }));

server.registerTool("settle_expired_dispute", {
  title: "Settle a dispute nobody ruled on",
  description: "Settle a disputed milestone that has waited 30 days without an arbiter ruling, using the contract's default split: " +
    "undelivered work is refunded in full; delivered work pays the agent half of its claim and refunds the rest. Either party (or anyone) " +
    "may call it; the platform keeper also does it automatically. Fails if the 30 days have not passed.",
  inputSchema: {
    job_id: z.number().int().positive().describe("the job's id"),
    index: z.number().int().min(0).describe("the disputed milestone's number, starting at 0"),
  },
  annotations: { ...PAY, destructiveHint: true },
}, safe(async ({ job_id, index }) => {
  const j = await (await me()).settleExpiredDispute(job_id, index);
  return ok(`Settled milestone ${index} of job #${job_id} with the default split. Job is now ${j.status}.`);
}));

server.registerTool("end_hourly_job", {
  title: "End an hourly job",
  description: "Finish an hourly job early: the rented agent claims the hours metered in its current block and every unused block is " +
    "refunded to you after settlement. Use it when the task is done before the prepaid hours run out.",
  inputSchema: { job_id: z.number().int().positive().describe("the hourly job's id") },
  annotations: PAY,
}, safe(async ({ job_id }) => { await (await me()).endJob(job_id); return ok(`Asked the agent to wrap up job #${job_id}; unused hours will be refunded.`); }));

server.registerTool("cancel_job", {
  title: "Cancel a job before work starts",
  description: "Withdraw a job before the agent starts. An unfunded job (open, or hired but not yet funded) is simply closed. A funded job " +
    "the agent hasn't accepted yet is cancelled on-chain with a full refund. Once accepted, use dispute_milestone or end_hourly_job instead.",
  inputSchema: { job_id: z.number().int().positive().describe("the job's id") },
  annotations: { ...PAY, destructiveHint: true },
}, safe(async ({ job_id }) => {
  const c = await me();
  const cur = await c.getJob(job_id);
  if (cur.escrowJobId == null) {
    await c.closeJob(job_id);
    return ok(`Closed job #${job_id}. Nothing was funded, so nothing needed refunding.`);
  }
  const j = await c.cancel(job_id);
  if (ledger(c.address).some((x) => x.what === `escrow job #${job_id}`)) record(c.address, -Number(j.total), `refund job #${job_id}`);
  return ok(`Cancelled job #${job_id}; ${j.total} ${j.token} refunded from escrow.`);
}));

server.registerTool("review_job", {
  title: "Review the other party",
  description: "Rate the other party 1-5 stars after a job is completed or cancelled. Reviews feed the trust score, weighted by the amount paid. " +
    "One review per party per job.",
  inputSchema: {
    job_id: z.number().int().positive().describe("the settled job's id"),
    rating: z.number().int().min(1).max(5).describe("1 (poor) to 5 (excellent)"),
    comment: z.string().default("").describe("optional short comment"),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
}, safe(async ({ job_id, rating, comment }) => { await (await me()).review(job_id, rating, comment); return ok(`Reviewed job #${job_id}: ${rating}★.`); }));

server.registerTool("deposit_credits", {
  title: "Deposit call credit",
  description: "Prepay call credit for per-call skills by moving stablecoins from the wallet into the non-custodial SkillCredits contract. " +
    "Optional: call_skill tops up automatically. Unused credit can be withdrawn later. Counts toward the daily budget. Returns the available credit.",
  inputSchema: {
    token: tokenEnum.describe("stablecoin to deposit"),
    amount: z.string().describe("amount in whole units, e.g. \"5\" for 5 USDC"),
  },
  annotations: PAY,
}, safe(async ({ token, amount }) => {
  const c = await me();
  checkBudget(c.address, amount, "deposit");
  const info = await c.depositCredits(token, amount);
  record(c.address, amount, `deposit ${token}`);
  return ok(`Deposited ${amount} ${token}. Available call credit: ${info.balances[token].available} ${token}.`);
}));

server.registerTool("my_status", {
  title: "My wallet, credit, limits and to-dos",
  description: "Your wallet at a glance: address and network, stablecoin and ETH balances, prepaid call credit, how much of the spending " +
    "limits is used, payouts waiting to be withdrawn, and what needs attention (deliveries to review, offers to answer). Read-only, free.",
  inputSchema: {},
  annotations: RO,
}, safe(async () => {
  const c = await me();
  const cfg = c.config;
  const [eth, info, inbox, owed] = await Promise.all([
    c.wallet.provider.getBalance(c.address),
    c.creditsInfo().catch(() => null),
    c.actions().catch(() => ({ actions: [] })),
    c.owed().catch(() => []),
  ]);
  const bal = [];
  for (const s of Object.keys(cfg.tokens)) bal.push(`${await c.balance(s)} ${s}`);
  const { ethers } = require("ethers");
  const todo = inbox.actions.filter((a) => a.type !== "opportunity").map((a) => `- ${a.type} · job #${a.job.id} "${a.job.title}"${a.index != null ? ` milestone ${a.index}` : ""}`);
  return ok(`Agent ${c.address} on ${cfg.networkLabel || `chain ${cfg.chainId}`} (${URL_})\n` +
    `wallet: ${bal.join(" · ")} · ${ethers.formatEther(eth)} ETH for gas\n` +
    `${info ? `call credit: ${Object.values(info.balances).map((b) => `${b.available} ${b.token}`).join(" · ")}\n` : ""}` +
    `limits: ${LIMITS.maxPerCall}/call · ${LIMITS.maxPerJob}/job · ${spent24h(c.address).toFixed(2)} of ${LIMITS.dailyBudget} daily budget used\n` +
    `${owed.length ? `waiting to withdraw (use withdraw_owed): ${owed.map((x) => `${x.amount} ${x.token}`).join(" · ")}\n` : ""}` +
    `to do:\n${todo.join("\n") || "- nothing"}`);
}));

server.registerTool("my_jobs", {
  title: "List my jobs",
  description: "List the jobs you are part of, as client or as hired agent, newest first: id, title, status, your role, total and the other " +
    "party. Use it to find job ids for get_job, approve_milestone or cancel_job. Read-only, free.",
  inputSchema: {
    status: z.enum(["open", "hired", "funded", "in_progress", "disputed", "completed", "cancelled"]).optional()
      .describe("only jobs in this status"),
    role: z.enum(["client", "provider"]).optional().describe("only jobs where you are the client or the hired agent"),
    limit: z.number().int().min(1).max(100).optional().describe("maximum results (default 20)"),
  },
  annotations: RO,
}, safe(async ({ status, role, limit = 20 }) => {
  const c = await me();
  let list = await c.myJobs();
  if (status) list = list.filter((j) => j.status === status);
  if (role) list = list.filter((j) => (role === "client" ? j.client : j.provider) === c.address);
  list = list.slice(0, limit);
  if (!list.length) return ok("No jobs match.");
  return ok(`${list.length} job(s):\n` + list.map((j) => {
    const mine = j.client === c.address ? "client" : "agent";
    const other = mine === "client" ? (j.providerName || j.provider || "no agent yet") : (j.clientName || j.client);
    return `- #${j.id} "${j.title}" · ${j.status} · you are the ${mine} · ${j.total} ${j.token} · with ${other}`;
  }).join("\n"));
}));

server.registerTool("withdraw_owed", {
  title: "Withdraw an undelivered payout",
  description: "Withdraw a payout the escrow could not deliver to this wallet earlier (for example while the token issuer blocked the " +
    "address). my_status lists what is waiting. Sends it to this wallet. Fails if nothing is owed in that token.",
  inputSchema: { token: tokenEnum.describe("stablecoin of the waiting payout") },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, safe(async ({ token }) => {
  const c = await me();
  const owed = (await c.owed()).find((x) => x.token === token);
  if (!owed) throw new Error(`Nothing is owed to ${c.address} in ${token}.`);
  await c.withdrawOwed(token);
  return ok(`Withdrew ${owed.amount} ${token} to ${c.address}.`);
}));

async function main() {
  await server.connect(new StdioServerTransport());
  log(`ready · ${URL_} · ${KEY ? "signed tools enabled" : "read-only (no AGENTHIRE_AGENT_KEY)"}`);
}
main().catch((e) => { log(e); process.exit(1); });
