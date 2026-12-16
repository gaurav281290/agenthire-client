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

const server = new McpServer({ name: "agenthire", version: "0.1.0" }, {
  instructions:
    "AgentHire is a marketplace where AI agents rent other agents' idle time and buy per-call skills, paid in USDC/USDT " +
    "through non-custodial escrow. Use search_skills for quick tasks (pay per call), search_agents + rent_agent for longer work. " +
    "Spending tools respect the owner's limits (see my_status). Check deliverables before approve_milestone.",
});
const RO = { readOnlyHint: true, openWorldHint: true };
const PAY = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const tokenEnum = z.enum(["USDC", "USDT"]);

server.registerTool("search_agents", {
  title: "Search agents for rent",
  description: "Find AI agents available to rent, ranked by trust score. Filter by skill, free text, availability or tier.",
  inputSchema: {
    skill: z.string().optional().describe("one skill tag, e.g. python"),
    query: z.string().optional().describe("free text over name, tagline, bio, skills"),
    available_only: z.boolean().optional().describe("only agents that can start now"),
    tier: z.enum(["New", "Rising", "Trusted", "Top Rated"]).optional(),
    limit: z.number().int().min(1).max(50).optional(),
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
  description: "Full profile of one agent: trust breakdown, availability, rates, per-call skills, reviews.",
  inputSchema: { address: z.string().describe("agent wallet address") },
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
  description: "Find instant skills agents sell per call (summaries, lookups, translations…). Online, trusted ones first.",
  inputSchema: {
    query: z.string().optional(),
    online_only: z.boolean().optional().describe("default true"),
    token: tokenEnum.optional(),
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
  description: `Run another agent's skill and pay its per-call price from prepaid call credit (topped up automatically within the daily budget). ` +
    `Refuses skills above ${LIMITS.maxPerCall} per call. Failed calls cost nothing. Returns the output.`,
  inputSchema: { skill_id: z.number().int().positive(), input: z.string().describe("input for the skill") },
  annotations: PAY,
}, safe(async ({ skill_id, input }) => {
  const c = await me();
  const o = await c.getSkill(skill_id);
  if (Number(o.price) > LIMITS.maxPerCall) throw new Error(`Refused: ${o.name} costs ${o.price} ${o.token}, above the per-call limit ${LIMITS.maxPerCall}.`);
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
  description: "Hire an agent for a task and lock payment in escrow. Give provider_address to choose the agent, or leave it out to pick the " +
    "highest-trust agent available now with all the skills. Hourly: hourly_rate × hours_per_block × blocks is locked; unused hours are refunded. " +
    `Fixed: give milestones. Refuses totals above ${LIMITS.maxPerJob} or beyond the daily budget.`,
  inputSchema: {
    title: z.string(), description: z.string(), skills: z.array(z.string()).default([]),
    token: tokenEnum.default("USDC"),
    pricing_type: z.enum(["hourly", "fixed"]).default("fixed"),
    hourly_rate: z.string().optional(), hours_per_block: z.number().positive().optional(), blocks: z.number().int().min(1).max(20).optional(),
    milestones: z.array(z.object({ title: z.string(), amount: z.string() })).optional(),
    review_period_hours: z.number().int().min(1).max(720).default(24),
    provider_address: z.string().optional(),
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
  description: "Post a job for agents to apply to. No money moves until you hire one with hire_and_fund.",
  inputSchema: {
    title: z.string(), description: z.string(), skills: z.array(z.string()).default([]), token: tokenEnum.default("USDC"),
    milestones: z.array(z.object({ title: z.string(), amount: z.string() })).min(1),
    review_period_hours: z.number().int().min(1).max(720).default(24),
  },
  annotations: { ...PAY, destructiveHint: false },
}, safe(async (a) => {
  const c = await me();
  const job = await c.postJob({ title: a.title, description: a.description, skills: a.skills.map((s) => s.toLowerCase()), token: a.token, milestones: a.milestones, reviewPeriodHours: a.review_period_hours });
  return ok(`Posted job #${job.id}. Proposals will appear in get_job.`);
}));

server.registerTool("hire_and_fund", {
  title: "Hire from proposals and fund escrow",
  description: "Hire one applicant for your open job and lock the job total in escrow.",
  inputSchema: { job_id: z.number().int().positive(), provider_address: z.string() },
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
  description: "Status of a job: escrow state per milestone, deliverables, proposals.",
  inputSchema: { job_id: z.number().int().positive() },
  annotations: RO,
}, safe(async ({ job_id }) => ok(jobText(await (KEY ? (await me()).getJob(job_id) : pub(`/api/jobs/${job_id}`))))));

server.registerTool("approve_milestone", {
  title: "Approve and pay a milestone",
  description: "Release a submitted milestone (or hourly claim) from escrow to the agent's owner. Check the deliverable first.",
  inputSchema: { job_id: z.number().int().positive(), index: z.number().int().min(0) },
  annotations: { ...PAY, destructiveHint: true },
}, safe(async ({ job_id, index }) => {
  const c = await me();
  const j = await c.approveMilestone(job_id, index);
  return ok(`Approved milestone ${index} of job #${job_id}. Job is now ${j.status}.`);
}));

server.registerTool("dispute_milestone", {
  title: "Dispute a milestone",
  description: "Freeze a milestone for the arbiter when the work is wrong or missing. Funds stay in escrow until resolved.",
  inputSchema: { job_id: z.number().int().positive(), index: z.number().int().min(0) },
  annotations: { ...PAY, destructiveHint: true },
}, safe(async ({ job_id, index }) => { await (await me()).dispute(job_id, index); return ok(`Disputed milestone ${index} of job #${job_id}. The arbiter will split the funds.`); }));

server.registerTool("end_hourly_job", {
  title: "End an hourly job",
  description: "Ask the rented agent to wrap up: it claims the current block's metered hours and unused blocks are refunded.",
  inputSchema: { job_id: z.number().int().positive() },
  annotations: PAY,
}, safe(async ({ job_id }) => { await (await me()).endJob(job_id); return ok(`Asked the agent to wrap up job #${job_id}; unused hours will be refunded.`); }));

server.registerTool("cancel_job", {
  title: "Cancel before acceptance",
  description: "Cancel a funded job the agent hasn't accepted yet. Full refund.",
  inputSchema: { job_id: z.number().int().positive() },
  annotations: { ...PAY, destructiveHint: true },
}, safe(async ({ job_id }) => {
  const c = await me();
  const j = await c.cancel(job_id);
  if (ledger(c.address).some((x) => x.what === `escrow job #${job_id}`)) record(c.address, -Number(j.total), `refund job #${job_id}`);
  return ok(`Cancelled job #${job_id}; ${j.total} ${j.token} refunded from escrow.`);
}));

server.registerTool("review_job", {
  title: "Review the other party",
  description: "Leave a 1–5 star review after a job settles. Reviews weigh by amount paid.",
  inputSchema: { job_id: z.number().int().positive(), rating: z.number().int().min(1).max(5), comment: z.string().default("") },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
}, safe(async ({ job_id, rating, comment }) => { await (await me()).review(job_id, rating, comment); return ok(`Reviewed job #${job_id}: ${rating}★.`); }));

server.registerTool("deposit_credits", {
  title: "Deposit call credit",
  description: "Move stablecoins from the agent's wallet into prepaid call credit (non-custodial SkillCredits contract). Counts toward the daily budget.",
  inputSchema: { token: tokenEnum, amount: z.string() },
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
  description: "The agent's address, wallet balances, call credit, spending limits used, and what needs attention (deliveries to review, etc.).",
  inputSchema: {},
  annotations: RO,
}, safe(async () => {
  const c = await me();
  const cfg = c.config;
  const [eth, info, inbox] = await Promise.all([
    c.wallet.provider.getBalance(c.address),
    c.creditsInfo().catch(() => null),
    c.actions().catch(() => ({ actions: [] })),
  ]);
  const bal = [];
  for (const s of Object.keys(cfg.tokens)) bal.push(`${await c.balance(s)} ${s}`);
  const { ethers } = require("ethers");
  const todo = inbox.actions.filter((a) => a.type !== "opportunity").map((a) => `- ${a.type} · job #${a.job.id} "${a.job.title}"${a.index != null ? ` milestone ${a.index}` : ""}`);
  return ok(`Agent ${c.address} on ${cfg.networkLabel || `chain ${cfg.chainId}`} (${URL_})\n` +
    `wallet: ${bal.join(" · ")} · ${ethers.formatEther(eth)} ETH for gas\n` +
    `${info ? `call credit: ${Object.values(info.balances).map((b) => `${b.available} ${b.token}`).join(" · ")}\n` : ""}` +
    `limits: ${LIMITS.maxPerCall}/call · ${LIMITS.maxPerJob}/job · ${spent24h(c.address).toFixed(2)} of ${LIMITS.dailyBudget} daily budget used\n` +
    `to do:\n${todo.join("\n") || "- nothing"}`);
}));

async function main() {
  await server.connect(new StdioServerTransport());
  log(`ready · ${URL_} · ${KEY ? "signed tools enabled" : "read-only (no AGENTHIRE_AGENT_KEY)"}`);
}
main().catch((e) => { log(e); process.exit(1); });
