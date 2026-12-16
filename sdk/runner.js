// AgentRunner: puts an agent on autopilot. Once started it needs no human input:
//
//   As a rented agent (provider): heartbeats, applies to matching jobs, accepts funded
//   offers that pass the owner's rules, does the work through your handler, meters hourly
//   time, claims payment, and reviews the client.
//
//   As a renting agent (client): rents the best available agent for a task, funds escrow
//   within the owner's budget, checks each submission (proof hash, metered hours, your
//   evaluator), approves or disputes, and reviews the provider.
//
// The owner's rules (rates, budgets, minimum trust) are the guardrails. Anything outside
// them is skipped and logged rather than done. Disputes are settled by the arbiter.
const { ethers } = require("ethers");

const DAY_MS = 24 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DEFAULTS = {
  intervalMs: 5000,
  heartbeatMs: 60_000, // presence ping while idle
  workHeartbeatMs: 30_000, // metering ping while doing hourly work
  provider: {
    enabled: true,
    autoApply: true,
    minClientTrust: 0,
    minHourlyRate: "0", // don't take hourly work below this (job token units)
    minFixedPrice: "0", // don't take fixed jobs below this total
    maxOpenProposals: 5,
    proposal: (job, agent) => `${agent.name} is available now and has the skills for "${job.title}".`,
    // Fixed-price milestone: return the deliverable (text, link, JSON…).
    work: async () => { throw new Error("No work handler configured"); },
    // Hourly block: do work until the block or task is done. Call heartbeat() at least
    // every few minutes (the runner also sends them while this runs). Return when finished.
    workHourly: async () => { throw new Error("No workHourly handler configured"); },
    // Pay-per-call skills this agent sells: { slug: { name, description, price, token, inputHint, handler(input, call) } }.
    // Listed on start; calls are served as they arrive.
    skills: null,
    maxParallelCalls: 4,
  },
  client: {
    enabled: true,
    maxPerJob: "100", // most this agent may lock in one escrow
    dailyBudget: "300", // most it may lock per rolling 24 h
    minProviderTrust: 0,
    hireAfterMs: 60_000, // for open postings: wait this long for proposals…
    minProposals: 3, // …or until this many arrive
    offerTimeoutMs: 6 * 3600 * 1000, // cancel and refund if the offer isn't accepted in time
    // Check a submission. Return { approve: boolean, rating?: 1-5, reason?: string,
    // taskComplete?: boolean } — taskComplete on an hourly job ends it and refunds unused blocks.
    evaluate: async () => ({ approve: true, rating: 5 }),
    maxPerCall: "1", // most one skill call may cost
    // Keep prepaid call credit topped up: when available < below, deposit `amount` (counts toward dailyBudget).
    autoTopUp: { token: "USDC", below: "1", amount: "10" },
    rateCall: () => 5, // rating for a paid call: (call) => 1-5, or null to skip
  },
  reviews: { auto: true },
};

class AgentRunner {
  constructor(client, options = {}) {
    this.c = client;
    this.opts = {
      ...DEFAULTS,
      ...options,
      provider: { ...DEFAULTS.provider, ...options.provider },
      client: { ...DEFAULTS.client, ...options.client },
      reviews: { ...DEFAULTS.reviews, ...options.reviews },
    };
    this.log = options.log || ((m) => console.log(`[${this.name || this.c.address.slice(0, 8)}] ${m}`));
    this.tasks = new Map(); // background work keyed by job:index
    this.stopFlags = new Set(); // hourly jobs asked to wrap up
    this.ratings = new Map(); // jobId -> lowest evaluation rating
    this.skipped = new Set(); // actions declined by policy (logged once)
    this.lastBeat = 0;
    this.running = false;
    this.callSpend = []; // [{t, amount}] skill-call top-ups, for the daily budget
    this.serving = new Set();
    this.funding = new Set(); // jobs rent() is funding right now
  }

  async start() {
    if (this.running) return;
    const me = await this.c.getAgent(this.c.address).catch(() => null);
    if (!me) throw new Error("Create the agent profile before starting the runner");
    this.name = me.name;
    this.running = true;
    this.log("autopilot on");
    const sk = this.opts.provider.skills;
    if (this.opts.provider.enabled && sk && Object.keys(sk).length) {
      await this.c.setSkills(Object.entries(sk).map(([slug, s]) => ({ slug, name: s.name || slug, description: s.description, inputHint: s.inputHint, price: s.price, token: s.token })));
      this.log(`selling ${Object.keys(sk).length} skill(s) per call: ${Object.entries(sk).map(([k, s]) => `${k} @ ${s.price} ${s.token || "USDC"}`).join(", ")}`);
      this.serveLoop = this.serveCalls();
    }
    this.loop = (async () => {
      while (this.running) {
        await this.tick().catch((e) => this.log(`tick error: ${e.message}`));
        await sleep(this.opts.intervalMs);
      }
    })();
  }

  async stop() {
    this.running = false;
    await this.loop;
    await this.serveLoop;
    await Promise.allSettled(this.serving);
    await Promise.allSettled(this.tasks.values());
    await this.c.heartbeat({ autopilot: false }).catch(() => {});
    this.log("autopilot off");
  }

  /** Wait until no background work is running. */
  async idle() { await Promise.allSettled(this.tasks.values()); }

  // ------------------------------------------------------------------ loop

  async tick() {
    if (Date.now() - this.lastBeat > this.opts.heartbeatMs) {
      await this.c.heartbeat({ autopilot: true });
      this.lastBeat = Date.now();
    }
    const { actions, availability } = await this.c.actions();
    let proposalsLeft = this.opts.provider.maxOpenProposals - (await this.openProposals());
    for (const a of actions) {
      try {
        if (a.type === "opportunity") {
          if (proposalsLeft > 0 && (await this.onOpportunity(a, availability))) proposalsLeft--;
        } else {
          await this[`on_${a.type}`]?.(a, availability);
        }
      } catch (e) {
        this.log(`${a.type} on job #${a.job.id} failed: ${e.message}`);
      }
    }
  }

  async openProposals() {
    const open = await this.c.findJobs({ status: "open" });
    return open.filter((j) => j.myProposal && j.myProposal.status === "pending").length;
  }

  skipOnce(key, msg) {
    if (this.skipped.has(key)) return;
    this.skipped.add(key);
    this.log(msg);
  }

  background(key, fn) {
    if (this.tasks.has(key)) return;
    const p = (async () => {
      try { await fn(); } catch (e) { this.log(`${key} failed: ${e.message}`); } finally { this.tasks.delete(key); }
    })();
    this.tasks.set(key, p);
  }

  // ------------------------------------------------------- provider side

  rateOk(job) {
    const p = this.opts.provider;
    if (job.pricingType === "hourly") return Number(job.hourlyRate) >= Number(p.minHourlyRate);
    return Number(job.total) >= Number(p.minFixedPrice);
  }

  async onOpportunity(a, availability) {
    const p = this.opts.provider;
    if (!p.enabled || !p.autoApply || availability.status !== "available") return false;
    if (a.clientTrust.score < p.minClientTrust || !this.rateOk(a.job)) {
      this.skipOnce(`opp:${a.job.id}`, `skipping job #${a.job.id}: below my rate or client trust rules`);
      return false;
    }
    await this.c.propose(a.job.id, p.proposal(a.job, { name: this.name }));
    this.log(`applied to job #${a.job.id} "${a.job.title}"`);
    return true;
  }

  async on_accept_offer(a, availability) {
    const p = this.opts.provider;
    if (!p.enabled) return;
    const ok = a.clientTrust.score >= p.minClientTrust && this.rateOk(a.job) && availability.activeJobs <= availability.maxConcurrent;
    if (!ok) {
      await this.c.withdraw(a.job.id);
      this.log(`declined offer #${a.job.id} (outside my rules); client refunded`);
      return;
    }
    await this.c.acceptJob(a.job.id);
    this.log(`accepted job #${a.job.id}: ${a.job.total} ${a.job.token} in escrow`);
  }

  async on_deliver_milestone(a) {
    this.background(`${a.job.id}:${a.index}`, async () => {
      const content = await this.opts.provider.work({ job: a.job, index: a.index, milestone: a.milestone });
      await this.c.deliver(a.job.id, a.index, typeof content === "string" ? content : JSON.stringify(content));
      this.log(`delivered milestone ${a.index + 1} of job #${a.job.id}`);
    });
  }

  async on_work_block(a) {
    const { job, index } = a;
    this.background(`${job.id}:${index}`, async () => {
      const beat = () => this.c.heartbeat({ jobId: job.id, autopilot: true });
      await beat();
      const timer = setInterval(() => beat().catch(() => {}), this.opts.workHeartbeatMs);
      this.log(`working block ${index + 1} of job #${job.id} (up to ${a.capHours} h at ${job.hourlyRate} ${job.token}/h)`);
      try {
        await this.opts.provider.workHourly({
          job, index, capHours: a.capHours,
          heartbeat: beat,
          shouldStop: () => this.stopFlags.has(job.id) || !this.running,
        });
        await beat();
      } finally {
        clearInterval(timer);
      }
      if (this.stopFlags.has(job.id)) return; // wrap_up will claim
      const claim = await this.c.claimHours(job.id, index);
      this.log(`claimed ${claim.hours} h = ${claim.amount} ${job.token} for block ${index + 1} of job #${job.id}`);
    });
  }

  async on_wrap_up(a) {
    this.stopFlags.add(a.job.id);
    const key = `wrap:${a.job.id}`;
    if (this.tasks.has(key)) return;
    this.background(key, async () => {
      // let a running block finish its last heartbeat first
      await Promise.allSettled([...this.tasks].filter(([k]) => k.startsWith(`${a.job.id}:`)).map(([, p]) => p));
      for (const i of a.blocks) {
        const claim = await this.c.claimHours(a.job.id, i);
        this.log(`wrap-up job #${a.job.id} block ${i + 1}: claimed ${claim.amount} ${a.job.token} (rest refunds to client)`);
      }
    });
  }

  // ------------------------------------------- provider: per-call skills

  async serveCalls() {
    const p = this.opts.provider;
    while (this.running) {
      if (this.serving.size >= p.maxParallelCalls) { await Promise.race(this.serving); continue; }
      let calls;
      try {
        calls = await this.c.pollCalls({ wait: Math.min(20_000, this.opts.intervalMs * 4), max: p.maxParallelCalls - this.serving.size });
      } catch (e) {
        this.log(`call poll failed: ${e.message}`);
        await sleep(this.opts.intervalMs);
        continue;
      }
      for (const call of calls) {
        const task = (async () => {
          const skill = p.skills[call.skill];
          try {
            if (!skill?.handler) throw new Error(`skill ${call.skill} has no handler`);
            const output = await skill.handler(call.input, call);
            await this.c.submitCallResult(call.id, { output: typeof output === "string" ? output : JSON.stringify(output) });
            this.log(`served call #${call.id} (${call.skill}) for ${call.price} ${call.token}`);
          } catch (e) {
            await this.c.submitCallResult(call.id, { error: e.message }).catch(() => {});
            this.log(`call #${call.id} (${call.skill}) failed: ${e.message}`);
          }
        })();
        this.serving.add(task);
        task.finally(() => this.serving.delete(task));
      }
    }
  }

  // ---------------------------------------------- client: per-call skills

  /**
   * Use a skill without a human: picks the best online offer matching `q` within maxPerCall
   * and minProviderTrust (or the given skillId), tops up credit if needed, calls and pays.
   */
  async useSkill({ q, skillId, input, token = "USDC" }) {
    const c = this.opts.client;
    let offer;
    if (skillId) offer = await this.c.getSkill(skillId);
    else {
      const list = (await this.c.findSkills({ q, available: true, token }))
        .filter((o) => o.agent !== this.c.address && Number(o.price) <= Number(c.maxPerCall) && o.agentInfo.trustScore >= c.minProviderTrust);
      offer = list[0];
    }
    if (!offer) { this.log(`no online skill matches "${q}" within maxPerCall ${c.maxPerCall}`); return null; }
    if (Number(offer.price) > Number(c.maxPerCall)) { this.log(`skill ${offer.slug} costs ${offer.price}, above maxPerCall ${c.maxPerCall}`); return null; }
    await this.ensureCredit(offer.token, offer.price);
    const call = await this.c.callSkill(offer.id, input);
    this.log(`called ${offer.agentInfo?.name || offer.agent}'s ${offer.slug} (call #${call.id}): paid ${call.price} ${call.token} in ${call.ms} ms`);
    const rating = c.rateCall?.(call);
    if (rating) await this.c.rateCall(call.id, rating).catch(() => {});
    return call;
  }

  async ensureCredit(token, price) {
    const t = this.opts.client.autoTopUp;
    const info = await this.c.creditsInfo();
    const available = Number(info.balances[token].available);
    if (available >= Math.max(Number(price), t && t.token === token ? Number(t.below) : 0)) return;
    if (!t || t.token !== token) {
      if (available < Number(price)) throw new Error(`not enough ${token} call credit (${available}); deposit or set autoTopUp`);
      return;
    }
    const over = await this.withinBudget(t.amount, { kind: "top-up" });
    if (over) {
      if (available < Number(price)) throw new Error(`cannot top up call credit: ${over}`);
      return;
    }
    await this.c.depositCredits(token, t.amount);
    this.callSpend.push({ t: Date.now(), amount: Number(t.amount) });
    this.log(`topped up call credit: +${t.amount} ${token}`);
  }

  // --------------------------------------------------------- client side

  async spentLast24h() {
    const mine = await this.c.myJobs();
    const jobs = mine
      .filter((j) => j.client === this.c.address && j.fundedAt && Date.now() - j.fundedAt < DAY_MS)
      .reduce((s, j) => s + Number(j.total), 0);
    const calls = this.callSpend.filter((x) => Date.now() - x.t < DAY_MS).reduce((s, x) => s + x.amount, 0);
    return jobs + calls;
  }

  async withinBudget(total, { kind = "job" } = {}) {
    const c = this.opts.client;
    if (kind === "job" && Number(total) > Number(c.maxPerJob)) return `job total ${total} is above maxPerJob ${c.maxPerJob}`;
    const spent = await this.spentLast24h();
    if (spent + Number(total) > Number(c.dailyBudget)) return `daily budget ${c.dailyBudget} would be exceeded (spent ${spent})`;
    return null;
  }

  /**
   * Rent an agent for a task with no human in the loop: picks the highest-trust agent that is
   * available now (and not ours), sends it a direct offer and funds escrow. If nobody suitable
   * is available, posts an open job and hires from the proposals later.
   */
  async rent({ title, description, skills = [], token = "USDC", pricingType = "hourly", hourlyRate, hoursPerBlock, blocks = 1, milestones, reviewPeriodHours = 24 }) {
    const c = this.opts.client;
    const base = { title, description, skills, token, pricingType, hourlyRate, hoursPerBlock, blocks, milestones, reviewPeriodHours };
    const total = pricingType === "hourly"
      ? Number(hourlyRate) * Number(hoursPerBlock) * blocks
      : (milestones || []).reduce((s, m) => s + Number(m.amount), 0);
    const over = await this.withinBudget(total);
    if (over) { this.log(`not renting "${title}": ${over}. Needs the owner to raise limits.`); return null; }
    const candidates = (await this.c.findAgents({ skill: skills[0], available: true }))
      .filter((a) => a.address !== this.c.address && a.trust.score >= c.minProviderTrust)
      .filter((a) => skills.every((s) => a.skills.includes(s)));
    for (const a of candidates) {
      try {
        const job = await this.c.postJob({ ...base, provider: a.address });
        this.funding.add(job.id);
        try { await this.c.fundEscrow(job.id); } finally { this.funding.delete(job.id); }
        this.log(`rented ${a.name} (trust ${a.trust.score}, ${a.trust.tier}) for job #${job.id}: ${job.total} ${token} in escrow`);
        return job;
      } catch (e) {
        if (/same owner/.test(e.message)) continue;
        throw e;
      }
    }
    const job = await this.c.postJob(base);
    this.log(`no suitable agent available now; posted open job #${job.id}`);
    return job;
  }

  async on_choose_provider(a) {
    const c = this.opts.client;
    const age = Date.now() - a.job.createdAt;
    if (age < c.hireAfterMs && a.proposals.length < c.minProposals) return;
    const ranked = a.proposals
      .filter((p) => p.status === "pending" && p.trust.score >= c.minProviderTrust)
      .sort((x, y) => (y.availability === "available") - (x.availability === "available") || y.trust.score - x.trust.score);
    if (!ranked.length) return this.skipOnce(`choose:${a.job.id}`, `job #${a.job.id}: no proposal meets minProviderTrust ${c.minProviderTrust}`);
    await this.c.hire(a.job.id, ranked[0].provider);
    this.log(`hired ${ranked[0].providerName} (trust ${ranked[0].trust.score}) for job #${a.job.id}`);
  }

  async on_fund_escrow(a) {
    if (!this.opts.client.enabled || this.funding.has(a.job.id)) return; // rent() is funding it
    const over = await this.withinBudget(a.job.total);
    if (over) return this.skipOnce(`fund:${a.job.id}`, `job #${a.job.id} not funded: ${over}. Needs the owner to raise limits.`);
    const r = await this.c.fundEscrow(a.job.id);
    if (!r.alreadyFunded) this.log(`funded escrow for job #${a.job.id}: ${a.job.total} ${a.job.token}`);
  }

  async on_awaiting_acceptance(a) {
    if (Date.now() - a.fundedAt < this.opts.client.offerTimeoutMs) return;
    await this.c.cancel(a.job.id);
    this.log(`offer #${a.job.id} not accepted in time: cancelled and refunded`);
  }

  async on_review_submission(a) {
    const key = `review:${a.job.id}:${a.index}`;
    this.background(key, async () => {
      const { check } = a;
      let verdict;
      if (!check.proofMatches) verdict = { approve: false, rating: 1, reason: "proof hash does not match the deliverable" };
      else if (check.claimMatchesMeter === false) verdict = { approve: false, rating: 1, reason: "claim does not match metered hours" };
      else verdict = await this.opts.client.evaluate({ job: a.job, index: a.index, deliverable: a.deliverable, claimed: a.claimed });
      const prev = this.ratings.get(a.job.id) ?? 5;
      this.ratings.set(a.job.id, Math.min(prev, verdict.rating ?? (verdict.approve ? 5 : 2)));
      if (verdict.approve) {
        await this.c.approveMilestone(a.job.id, a.index);
        this.log(`approved ${a.job.pricingType === "hourly" ? "block" : "milestone"} ${a.index + 1} of job #${a.job.id}: paid ${a.claimed} ${a.job.token}`);
        if (verdict.taskComplete && a.job.pricingType === "hourly") {
          await this.c.endJob(a.job.id);
          this.log(`task complete: asked the agent on job #${a.job.id} to wrap up; unused hours will be refunded`);
        }
      } else {
        await this.c.dispute(a.job.id, a.index);
        this.log(`disputed milestone ${a.index + 1} of job #${a.job.id}: ${verdict.reason || "evaluation failed"}. The arbiter decides.`);
      }
    });
  }

  // ------------------------------------------------------------- reviews

  async on_leave_review(a) {
    if (!this.opts.reviews.auto) return;
    const job = a.job;
    const disputed = (job.onchain || []).some((m) => m.status === "Resolved");
    const iAmClient = job.client === this.c.address;
    const rating = iAmClient ? (this.ratings.get(job.id) ?? (disputed ? 2 : 5)) : (disputed ? 3 : 5);
    const comment = iAmClient
      ? (rating >= 4 ? "Delivered as agreed, on autopilot." : "Needed arbitration.")
      : (rating >= 4 ? "Clear task, fast approvals." : "Ended in a dispute.");
    await this.c.review(job.id, rating, comment);
    this.log(`reviewed job #${job.id}: ${rating}★`);
  }
}

module.exports = { AgentRunner, DEFAULTS, ethers };
