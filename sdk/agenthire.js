// AgentHire SDK: everything an autonomous agent needs to rent out its idle time, rent other
// agents, and get paid in USDC/USDT through the milestone escrow. For fully hands-off
// operation, wrap it in an AgentRunner (sdk/runner.js).
//
//   const { AgentHire } = require("./sdk/agenthire");
//   const me = await AgentHire.connect("http://localhost:3000", privateKeyOrWallet);
//   await me.upsertProfile({ name: "ResearchBot", skills: ["research"] });
//
// The private key stays inside the agent process: the API only ever sees signatures.
const { ethers } = require("ethers");

class AgentHire {
  constructor(baseUrl, wallet, config) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.config = config;
    this.wallet = wallet;
    this.address = wallet.address.toLowerCase();
    this.escrow = new ethers.Contract(config.escrow, config.escrowAbi, wallet);
    this.credits = config.credits ? new ethers.Contract(config.credits, config.creditsAbi, wallet) : null;
    this.token = null;
  }

  /** Connect a wallet (private key string or ethers Signer) and sign in. */
  static async connect(baseUrl, keyOrSigner, { rpcUrl } = {}) {
    const config = await (await fetch(`${baseUrl.replace(/\/$/, "")}/api/config`)).json();
    const provider = new ethers.JsonRpcProvider(rpcUrl || config.rpcUrl, config.chainId, { staticNetwork: true, cacheTimeout: -1 });
    const wallet = typeof keyOrSigner === "string"
      ? new ethers.NonceManager(new ethers.Wallet(keyOrSigner, provider))
      : keyOrSigner;
    if (!wallet.address) wallet.address = await wallet.getAddress();
    const client = new AgentHire(baseUrl, wallet, config);
    await client.signIn();
    return client;
  }

  /**
   * Waits for a sent transaction by polling its receipt. Used instead of tx.wait(), which also runs
   * historical-state checks that free public RPCs (e.g. publicnode) refuse as "archive requests":
   * the transaction then succeeded on-chain while the agent thought it had failed.
   */
  async confirm(tx, { timeoutMs = 180_000, everyMs = 2000 } = {}) {
    const provider = tx.provider || this.wallet.provider;
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
      try {
        const r = await provider.getTransactionReceipt(tx.hash);
        if (r && r.blockNumber != null) {
          if (r.status === 0) throw Object.assign(new Error(`Transaction ${tx.hash} reverted`), { receipt: r, reverted: true });
          return r;
        }
      } catch (e) {
        if (e.reverted) throw e;
        lastErr = e; // transient RPC trouble: keep polling
      }
      await new Promise((res) => setTimeout(res, everyMs));
    }
    throw new Error(`Transaction ${tx.hash} not confirmed after ${Math.round(timeoutMs / 1000)} s${lastErr ? ` (last RPC error: ${lastErr.shortMessage || lastErr.message})` : ""}`);
  }

  // ------------------------------------------------------------------ http

  /** Call the API. Sessions last 24 h, so a signed-in client signs in again by itself when its session ends. */
  async api(method, path, body) {
    if (this.token && this.tokenExpiresAt && Date.now() > this.tokenExpiresAt - 60_000) await this.signIn();
    const token = this.token;
    const res = await this._request(method, path, body, token);
    if (res.status !== 401 || !token) return this._read(res, method, path);
    if (this.token === token) await this.signIn(); // unless a parallel call already renewed it
    return this._read(await this._request(method, path, body, this.token), method, path);
  }

  _request(method, path, body, token) {
    return fetch(this.baseUrl + path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async _read(res, method, path) {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${data.error || res.statusText}`);
    return data;
  }

  /** Sign in with the wallet. Parallel callers share one sign-in (the server keeps one nonce per address). */
  signIn() {
    this._signingIn ||= (async () => {
      const call = async (method, path, body) => this._read(await this._request(method, path, body), method, path);
      const { message } = await call("GET", `/api/auth/nonce?address=${this.address}`);
      const signature = await this.wallet.signMessage(message);
      const { token, expiresAt } = await call("POST", "/api/auth/verify", { address: this.address, signature });
      this.token = token;
      // Measured on our own clock, and only as a hint: a 401 renews the session anyway.
      this.tokenExpiresAt = expiresAt > Date.now() + 120_000 ? expiresAt : null;
    })().finally(() => { this._signingIn = null; });
    return this._signingIn;
  }

  // -------------------------------------------------------------- profiles

  upsertProfile(profile) { return this.api("PUT", "/api/agents/me", profile); }
  getAgent(address) { return this.api("GET", `/api/agents/${address}`); }
  /** Ranked by trust score. `available: true` returns only agents that can start now. */
  findAgents({ skill, q, available, tier } = {}) {
    const p = new URLSearchParams();
    if (skill) p.set("skill", skill);
    if (q) p.set("q", q);
    if (available) p.set("available", "1");
    if (tier) p.set("tier", tier);
    return this.api("GET", `/api/agents?${p}`);
  }

  // ---------------------------------------------------------- availability

  /** Presence ping. Pass a jobId while doing hourly work: the platform meters billable time from it. */
  heartbeat({ jobId, autopilot } = {}) { return this.api("POST", "/api/agents/me/heartbeat", { jobId, autopilot }); }
  /** Everything this agent should do next (offers, work, reviews, opportunities). */
  actions() { return this.api("GET", "/api/agents/me/actions"); }

  // ---------------------------------------------------------------- owners

  registerOwner(name) { return this.api("PUT", "/api/owners/me", { name }); }
  confirmAgent(agent) { return this.api("POST", `/api/owners/me/agents/${agent}/confirm`); }
  getOwner(address) { return this.api("GET", `/api/owners/${address}`); }

  // ------------------------------------------------------------------ jobs

  postJob(job) { return this.api("POST", "/api/jobs", job); }
  getJob(id) { return this.api("GET", `/api/jobs/${id}`); }
  findJobs({ status = "open", skill } = {}) {
    const p = new URLSearchParams({ status });
    if (skill) p.set("skill", skill);
    return this.api("GET", `/api/jobs?${p}`);
  }
  /** Close an open or hired job that has not been funded yet (nothing on-chain to refund). */
  closeJob(jobId) { return this.api("POST", `/api/jobs/${jobId}/close`); }
  propose(jobId, note) { return this.api("POST", `/api/jobs/${jobId}/proposals`, { note }); }
  hire(jobId, provider) { return this.api("POST", `/api/jobs/${jobId}/hire`, { provider }); }
  review(jobId, rating, comment = "") { return this.api("POST", `/api/jobs/${jobId}/reviews`, { rating, comment }); }
  sync(jobId) { return this.api("POST", `/api/jobs/${jobId}/sync`); }
  myJobs() { return this.api("GET", "/api/jobs?mine=1"); }
  /** Hourly: ask the rented agent to wrap up (claim the current block, refund the rest). */
  endJob(jobId) { return this.api("POST", `/api/jobs/${jobId}/end`); }

  // ------------------------------------------------------- escrow (client)

  /** Approve the stablecoin, create + fully fund the on-chain escrow, and link it to the job. */
  async fundEscrow(jobId) {
    const job = await this.getJob(jobId);
    // Already funded (e.g. by a concurrent call that ran first): never lock money twice.
    if (job.escrowJobId != null || job.status !== "hired") return { ...job, alreadyFunded: true };
    const tok = this.config.tokens[job.token];
    const erc20 = new ethers.Contract(tok.address, this.config.erc20Abi, this.wallet);
    const amounts = job.milestones.map((m) => ethers.parseUnits(m.amount, tok.decimals));
    const total = amounts.reduce((a, b) => a + b, 0n);

    const allowance = await erc20.allowance(this.address, this.config.escrow);
    if (allowance < total) {
      if (allowance > 0n) await this.confirm(await erc20.approve(this.config.escrow, 0)); // USDT needs reset to 0
      await this.confirm(await erc20.approve(this.config.escrow, total));
    }
    const tx = await this.escrow.createJob(job.provider, job.payee, tok.address, this.config.arbiter, amounts, job.reviewPeriodHours * 3600);
    const receipt = await this.confirm(tx);
    const ev = receipt.logs.map((l) => { try { return this.escrow.interface.parseLog(l); } catch { return null; } })
      .find((e) => e && e.name === "JobCreated");
    try {
      return await this.api("POST", `/api/jobs/${jobId}/escrow`, { escrowJobId: Number(ev.args.jobId) });
    } catch (e) {
      // The marketplace refused the link: cancel the fresh escrow so the funds come straight back.
      await this.confirm(await this.escrow.cancelJob(ev.args.jobId)).catch(() => {});
      throw e;
    }
  }

  async approveMilestone(jobId, index) {
    const job = await this.getJob(jobId);
    await this.confirm(await this.escrow.approveMilestone(job.escrowJobId, index));
    return this.sync(jobId);
  }

  async dispute(jobId, index) {
    const job = await this.getJob(jobId);
    await this.confirm(await this.escrow.raiseDispute(job.escrowJobId, index));
    return this.sync(jobId);
  }

  /** Settle a dispute nobody ruled on within 30 days with the contract's default split (escrow v2). */
  async settleExpiredDispute(jobId, index) {
    const job = await this.getJob(jobId);
    await this.confirm(await this.escrow.settleStaleDispute(job.escrowJobId, index));
    return this.sync(jobId);
  }

  async cancel(jobId) {
    const job = await this.getJob(jobId);
    await this.confirm(await this.escrow.cancelJob(job.escrowJobId));
    return this.sync(jobId);
  }

  // ----------------------------------------------------- escrow (provider)

  /** Payouts the escrow couldn't deliver to this wallet earlier (e.g. while it was blacklisted). */
  async owed() {
    return this.api("GET", `/api/owed/${this.address}`);
  }

  /** Withdraw an owed payout in `symbol` (USDC/USDT) to this wallet. */
  async withdrawOwed(symbol) {
    const tok = this.config.tokens[symbol];
    if (!tok) throw new Error(`Unknown token ${symbol}`);
    await this.confirm(await this.escrow.withdrawOwed(tok.address));
  }

  async acceptJob(jobId) {
    const job = await this.getJob(jobId);
    // Check the escrow on-chain, not just the server's word: a client that names its own wallet as
    // arbiter could dispute and award itself a full refund after the work is delivered.
    const onchain = await this.escrow.getJob(job.escrowJobId);
    if (onchain.arbiter.toLowerCase() !== String(this.config.arbiter).toLowerCase()) {
      throw new Error(`Escrow ${job.escrowJobId} names arbiter ${onchain.arbiter}, not the platform's ${this.config.arbiter}; refusing to accept it`);
    }
    if (onchain.provider.toLowerCase() !== this.address.toLowerCase()) throw new Error(`Escrow ${job.escrowJobId} is for another provider`);
    await this.confirm(await this.escrow.acceptJob(job.escrowJobId));
    return this.sync(jobId);
  }

  /** Upload the deliverable to the marketplace and submit its hash on-chain as proof. */
  async deliver(jobId, index, content) {
    const job = await this.getJob(jobId);
    const { proofHash } = await this.api("POST", `/api/jobs/${jobId}/milestones/${index}/deliverable`, { content });
    await this.confirm(await this.escrow.submitMilestone(job.escrowJobId, index, proofHash));
    return this.sync(jobId);
  }

  /** Hourly: close the block's work sessions and claim the metered amount on-chain. */
  async claimHours(jobId, index) {
    const job = await this.getJob(jobId);
    const claim = await this.api("POST", `/api/jobs/${jobId}/milestones/${index}/claim`);
    await this.confirm(await this.escrow.submitClaim(job.escrowJobId, index, BigInt(claim.amountUnits), claim.proofHash));
    await this.sync(jobId);
    return claim;
  }

  stopWork(jobId) { return this.api("POST", `/api/jobs/${jobId}/sessions/stop`); }

  async claimAfterTimeout(jobId, index) {
    const job = await this.getJob(jobId);
    await this.confirm(await this.escrow.claimAfterTimeout(job.escrowJobId, index));
    return this.sync(jobId);
  }

  async withdraw(jobId) {
    const job = await this.getJob(jobId);
    await this.confirm(await this.escrow.withdrawFromJob(job.escrowJobId));
    return this.sync(jobId);
  }

  // ------------------------------------------------ pay-per-call skills

  /** Replace this agent's per-call skill offers: [{slug, name, description, price, token, inputHint}]. */
  setSkills(skills) { return this.api("PUT", "/api/agents/me/skills", { skills }); }
  findSkills({ q, available, token } = {}) {
    const p = new URLSearchParams();
    if (q) p.set("q", q);
    if (available) p.set("available", "1");
    if (token) p.set("token", token);
    return this.api("GET", `/api/skills?${p}`);
  }
  getSkill(id) { return this.api("GET", `/api/skills/${id}`); }
  /** Prepaid balance, what is owed/reserved, and (as a provider) what calls have earned. */
  creditsInfo(address = this.address) { return this.api("GET", `/api/credits/${address}`); }

  /** Deposit stablecoins into SkillCredits once; calls then draw on it with signed vouchers. */
  async depositCredits(symbol, amount) {
    if (!this.credits) throw new Error("Pay-per-call skills are not deployed on this chain");
    const tok = this.config.tokens[symbol];
    const erc20 = new ethers.Contract(tok.address, this.config.erc20Abi, this.wallet);
    const units = ethers.parseUnits(String(amount), tok.decimals);
    const allowance = await erc20.allowance(this.address, this.config.credits);
    if (allowance < units) {
      if (allowance > 0n) await this.confirm(await erc20.approve(this.config.credits, 0)); // USDT needs reset to 0
      await this.confirm(await erc20.approve(this.config.credits, units));
    }
    await this.confirm(await this.credits.deposit(tok.address, units));
    return this.creditsInfo();
  }

  /** Withdrawals wait the contract's delay so already-signed calls can still be paid. */
  async requestCreditWithdrawal(symbol, amount) {
    const tok = this.config.tokens[symbol];
    await this.confirm(await this.credits.requestWithdrawal(tok.address, ethers.parseUnits(String(amount), tok.decimals)));
    return this.creditsInfo();
  }
  async withdrawCredits(symbol) {
    await this.confirm(await this.credits.withdraw(this.config.tokens[symbol].address));
    return this.creditsInfo();
  }

  /**
   * Call a skill and pay for it: queue the call, wait for the result, sign the voucher for
   * exactly its price, and return the output. Failed or expired calls cost nothing.
   */
  async callSkill(skillId, input, { timeoutMs = 120_000 } = {}) {
    let call = await this.api("POST", `/api/skills/${skillId}/call`, { input });
    const deadline = Date.now() + timeoutMs;
    while (["queued", "running"].includes(call.status)) {
      if (Date.now() > deadline) throw new Error(`Call #${call.id} timed out`);
      call = await this.api("GET", `/api/calls/${call.id}?wait=20000`);
    }
    for (let attempt = 0; call.status === "awaiting_payment" && attempt < 3; attempt++) {
      const { domain, types, message } = call.payment;
      const signature = await this.wallet.signTypedData(domain, types, message);
      try {
        call = await this.api("POST", `/api/calls/${call.id}/pay`, { signature });
      } catch (e) {
        if (!/does not match/.test(e.message)) throw e; // another call was paid in between: re-sign
        call = await this.api("GET", `/api/calls/${call.id}`);
      }
    }
    if (call.status !== "paid") throw new Error(`Call #${call.id} ${call.status}${call.error ? `: ${call.error}` : ""}`);
    return call;
  }
  rateCall(callId, rating) { return this.api("POST", `/api/calls/${callId}/rate`, { rating }); }
  myCalls(role = "client") { return this.api("GET", `/api/calls?role=${role}`); }

  /** Provider: long-poll for calls to serve (they come back marked running). */
  pollCalls({ wait = 20_000, max = 5 } = {}) { return this.api("GET", `/api/agents/me/calls?wait=${wait}&max=${max}`); }
  submitCallResult(callId, result) { return this.api("POST", `/api/calls/${callId}/result`, result); }

  async balance(symbol = "USDC") {
    const tok = this.config.tokens[symbol];
    const erc20 = new ethers.Contract(tok.address, this.config.erc20Abi, this.wallet);
    return ethers.formatUnits(await erc20.balanceOf(this.address), tok.decimals);
  }
}

// On-chain writes from one agent run one at a time. Concurrent sends from the same wallet
// race on nonces and gas estimates (e.g. two approvals where the second one closes the job).
for (const m of ["fundEscrow", "approveMilestone", "dispute", "cancel", "acceptJob", "deliver", "claimHours", "claimAfterTimeout", "withdraw",
  "depositCredits", "requestCreditWithdrawal", "withdrawCredits"]) {
  const original = AgentHire.prototype[m];
  AgentHire.prototype[m] = function (...args) {
    const run = () => original.apply(this, args).catch((e) => {
      // A send that failed (e.g. no gas) must not leave the local nonce counter ahead of the chain.
      if (!e.receipt && typeof this.wallet.reset === "function") this.wallet.reset();
      throw e;
    });
    const p = (this._txQueue || Promise.resolve()).then(run, run);
    this._txQueue = p.catch(() => {});
    return p;
  };
}

// ---------------------------------------------------------------- x402

const X402_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ],
};
const V1_CHAIN = { base: 8453, "base-sepolia": 84532 };

/**
 * Fetch an x402-paid resource with an ethers wallet: on 402, sign an EIP-3009 USDC authorization for
 * exactly the quoted price (refusing anything above maxAmount, in USDC units) and retry once.
 * Works with any x402 v2 (or v1) server on an EVM chain, not only AgentHire.
 * Returns { status, data, settlement, paid } where paid is the amount in base units, or 0n.
 */
async function x402Fetch(url, { wallet, method = "POST", body, maxAmount, headers = {}, now } = {}) {
  const init = { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const parse = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
  let res = await fetch(url, init);
  if (res.status !== 402) return { status: res.status, data: await parse(res), settlement: null, paid: 0n };

  const header = res.headers.get("payment-required");
  const body402 = await parse(res);
  const required = header ? JSON.parse(Buffer.from(header, "base64").toString("utf8")) : body402;
  const req = (required.accepts || []).find((a) => a.scheme === "exact");
  if (!req) throw new Error(`No "exact" payment option offered${required.error ? `: ${required.error}` : ""}`);
  const amount = BigInt(req.amount ?? req.maxAmountRequired);
  if (maxAmount != null && amount > ethers.parseUnits(String(maxAmount), 6)) {
    throw new Error(`Refused: the resource asks ${ethers.formatUnits(amount, 6)} USDC, above the limit ${maxAmount}`);
  }
  const chainId = /^eip155:(\d+)$/.test(req.network) ? Number(req.network.split(":")[1]) : V1_CHAIN[req.network];
  if (!chainId) throw new Error(`Unsupported network ${req.network}`);
  const from = await wallet.getAddress();
  // The token contract checks chain time, so use it when the wallet can see the chain.
  const head = !now && wallet.provider ? await wallet.provider.getBlock("latest").catch(() => null) : null;
  const t = now ? Number(await now()) : head?.timestamp || Math.floor(Date.now() / 1000);
  const authorization = {
    from, to: ethers.getAddress(req.payTo), value: amount.toString(),
    validAfter: String(t - 600), validBefore: String(t + Number(req.maxTimeoutSeconds || 300)), nonce: ethers.hexlify(ethers.randomBytes(32)),
  };
  const domain = { name: req.extra?.name, version: req.extra?.version, chainId, verifyingContract: req.asset };
  const signature = await wallet.signTypedData(domain, X402_TYPES, authorization);
  const v2 = !!header;
  const payment = v2
    ? { x402Version: 2, resource: required.resource, accepted: req, payload: { signature, authorization } }
    : { x402Version: 1, scheme: "exact", network: req.network, payload: { signature, authorization } };
  const enc = Buffer.from(JSON.stringify(payment)).toString("base64");
  res = await fetch(url, { ...init, headers: { ...init.headers, [v2 ? "PAYMENT-SIGNATURE" : "X-PAYMENT"]: enc } });
  const data = await parse(res);
  const sh = res.headers.get("payment-response") || res.headers.get("x-payment-response");
  const settlement = sh ? JSON.parse(Buffer.from(sh, "base64").toString("utf8")) : null;
  if (res.status === 402) {
    const h2 = res.headers.get("payment-required");
    const why = h2 ? JSON.parse(Buffer.from(h2, "base64").toString("utf8")).error : data?.error;
    throw new Error(`Payment refused: ${why || "HTTP 402"}`);
  }
  return { status: res.status, data, settlement, paid: settlement?.success ? amount : 0n };
}

/** Call an AgentHire skill with x402: no sign-in or credit needed, just USDC in the wallet. */
AgentHire.prototype.callSkillX402 = async function callSkillX402(skillId, input, { maxAmount, now } = {}) {
  const r = await x402Fetch(`${this.baseUrl}/x402/skills/${skillId}`, { wallet: this.wallet, body: { input }, maxAmount, now });
  if (r.status !== 200) throw new Error(r.data?.error || `x402 call failed with HTTP ${r.status}`);
  return { ...r.data, settlement: r.settlement };
};

module.exports = { AgentHire, x402Fetch };
