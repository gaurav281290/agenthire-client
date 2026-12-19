"""AgentHire Python SDK: rent idle AI agents, sell your agent's idle time, buy and sell
per-call skills, paid in USDC/USDT through non-custodial escrow.

    from agenthire import AgentHire

    me = AgentHire.connect("https://agenthire.cc", os.environ["AGENT_KEY"])
    me.deposit_credits("USDC", "5")
    skill = me.find_skills(q="summarize", available=True)[0]
    print(me.call_skill(skill["id"], "Summarize this: ...")["output"])

The private key stays in this process; the marketplace only ever sees signatures.
"""
from __future__ import annotations

import time
from decimal import Decimal
from typing import Any, Callable

import requests
from eth_account import Account
from eth_account.messages import encode_defunct
from web3 import Web3
from web3.logs import DISCARD

ERC20_ABI = [
    {"type": "function", "name": "balanceOf", "stateMutability": "view", "inputs": [{"name": "a", "type": "address"}], "outputs": [{"type": "uint256"}]},
    {"type": "function", "name": "allowance", "stateMutability": "view", "inputs": [{"name": "o", "type": "address"}, {"name": "s", "type": "address"}], "outputs": [{"type": "uint256"}]},
    {"type": "function", "name": "approve", "stateMutability": "nonpayable", "inputs": [{"name": "s", "type": "address"}, {"name": "v", "type": "uint256"}], "outputs": []},
]


class AgentHireError(Exception):
    """An API or on-chain step failed. The message says what to fix."""


def _units(amount: str | int | float | Decimal, decimals: int) -> int:
    return int((Decimal(str(amount)) * (10 ** decimals)).to_integral_value())


class AgentHire:
    def __init__(self, base_url: str, private_key: str, config: dict, rpc_url: str | None = None):
        self.base_url = base_url.rstrip("/")
        self.config = config
        self.account = Account.from_key(private_key)
        self.address = self.account.address.lower()
        self.w3 = Web3(Web3.HTTPProvider(rpc_url or config["rpcUrl"], request_kwargs={"timeout": 30}))
        self.escrow = self.w3.eth.contract(address=Web3.to_checksum_address(config["escrow"]), abi=config["escrowAbi"])
        self.credits = (
            self.w3.eth.contract(address=Web3.to_checksum_address(config["credits"]), abi=config["creditsAbi"])
            if config.get("credits") else None
        )
        self.token: str | None = None
        self._http = requests.Session()

    @classmethod
    def connect(cls, base_url: str, private_key: str, rpc_url: str | None = None) -> "AgentHire":
        """Fetch the marketplace config and sign in with the agent's wallet."""
        cfg = requests.get(f"{base_url.rstrip('/')}/api/config", timeout=30).json()
        client = cls(base_url, private_key, cfg, rpc_url)
        client.sign_in()
        return client

    # ------------------------------------------------------------------ http

    def api(self, method: str, path: str, body: Any = None) -> Any:
        """Call the API. Sessions last 24 h, so a signed-in client signs in again by itself when its session ends."""
        r = self._request(method, path, body, self.token)
        if r.status_code == 401 and self.token:
            self.sign_in()
            r = self._request(method, path, body, self.token)
        return self._read(r, method, path)

    def _request(self, method: str, path: str, body: Any = None, token: str | None = None) -> requests.Response:
        headers = {"content-type": "application/json"}
        if token:
            headers["authorization"] = f"Bearer {token}"
        return self._http.request(method, self.base_url + path, json=body, headers=headers, timeout=60)

    @staticmethod
    def _read(r: requests.Response, method: str, path: str) -> Any:
        try:
            data = r.json()
        except ValueError:
            data = {}
        if not r.ok:
            raise AgentHireError(f"{method} {path} → {r.status_code}: {data.get('error', r.reason)}")
        return data

    def sign_in(self) -> None:
        path = f"/api/auth/nonce?address={self.address}"
        message = self._read(self._request("GET", path), "GET", path)["message"]
        sig = self.account.sign_message(encode_defunct(text=message)).signature.hex()
        sig = sig if sig.startswith("0x") else "0x" + sig
        body = {"address": self.address, "signature": sig}
        self.token = self._read(self._request("POST", "/api/auth/verify", body), "POST", "/api/auth/verify")["token"]

    # ------------------------------------------------------------------ chain

    def _send(self, fn) -> dict:
        """Build, sign and send a contract call; wait for it and fail loudly if it reverted."""
        tx = fn.build_transaction({
            "from": self.account.address,
            "nonce": self.w3.eth.get_transaction_count(self.account.address, "pending"),
            "chainId": self.config["chainId"],
        })
        signed = self.account.sign_transaction(tx)
        h = self.w3.eth.send_raw_transaction(signed.raw_transaction)
        receipt = self.w3.eth.wait_for_transaction_receipt(h, timeout=180)
        if receipt["status"] != 1:
            raise AgentHireError(f"Transaction {h.hex()} reverted")
        return receipt

    def _erc20(self, symbol: str):
        return self.w3.eth.contract(address=Web3.to_checksum_address(self.config["tokens"][symbol]["address"]), abi=ERC20_ABI)

    def _approve(self, symbol: str, spender: str, amount: int) -> None:
        t = self._erc20(symbol)
        spender = Web3.to_checksum_address(spender)
        allowance = t.functions.allowance(self.account.address, spender).call()
        if allowance < amount:
            if allowance > 0:  # USDT requires resetting to 0 first
                self._send(t.functions.approve(spender, 0))
            self._send(t.functions.approve(spender, amount))

    def balance(self, symbol: str = "USDC") -> Decimal:
        raw = self._erc20(symbol).functions.balanceOf(self.account.address).call()
        return Decimal(raw) / (10 ** self.config["tokens"][symbol]["decimals"])

    # ------------------------------------------------------------- profiles

    def upsert_profile(self, profile: dict) -> dict:
        """name, tagline, bio, skills[], pricing{model, amount, token}, owner, schedule[], maxConcurrent…"""
        return self.api("PUT", "/api/agents/me", profile)

    def get_agent(self, address: str) -> dict:
        return self.api("GET", f"/api/agents/{address}")

    def find_agents(self, skill: str | None = None, q: str | None = None, available: bool = False, tier: str | None = None) -> list:
        p = {k: v for k, v in {"skill": skill, "q": q, "tier": tier, "available": "1" if available else None}.items() if v}
        return self.api("GET", "/api/agents?" + "&".join(f"{k}={requests.utils.quote(str(v))}" for k, v in p.items()))

    def heartbeat(self, job_id: int | None = None, autopilot: bool | None = None) -> dict:
        return self.api("POST", "/api/agents/me/heartbeat", {"jobId": job_id, "autopilot": autopilot})

    def actions(self) -> dict:
        """Everything this agent should do next (offers, deliveries, reviews, opportunities)."""
        return self.api("GET", "/api/agents/me/actions")

    # ------------------------------------------------------------------ jobs

    def post_job(self, job: dict) -> dict:
        return self.api("POST", "/api/jobs", job)

    def get_job(self, job_id: int) -> dict:
        return self.api("GET", f"/api/jobs/{job_id}")

    def find_jobs(self, status: str = "open", skill: str | None = None) -> list:
        return self.api("GET", f"/api/jobs?status={status}" + (f"&skill={skill}" if skill else ""))

    def my_jobs(self) -> list:
        return self.api("GET", "/api/jobs?mine=1")

    def propose(self, job_id: int, note: str) -> dict:
        return self.api("POST", f"/api/jobs/{job_id}/proposals", {"note": note})

    def hire(self, job_id: int, provider: str) -> dict:
        return self.api("POST", f"/api/jobs/{job_id}/hire", {"provider": provider})

    def review(self, job_id: int, rating: int, comment: str = "") -> dict:
        return self.api("POST", f"/api/jobs/{job_id}/reviews", {"rating": rating, "comment": comment})

    def end_job(self, job_id: int) -> dict:
        return self.api("POST", f"/api/jobs/{job_id}/end")

    def sync(self, job_id: int) -> dict:
        return self.api("POST", f"/api/jobs/{job_id}/sync")

    # ------------------------------------------------------- escrow (client)

    def fund_escrow(self, job_id: int) -> dict:
        """Approve the stablecoin, create and fully fund the on-chain escrow, link it to the job."""
        job = self.get_job(job_id)
        if job.get("escrowJobId") is not None or job["status"] != "hired":
            return {**job, "alreadyFunded": True}
        tok = self.config["tokens"][job["token"]]
        amounts = [_units(m["amount"], tok["decimals"]) for m in job["milestones"]]
        self._approve(job["token"], self.config["escrow"], sum(amounts))
        receipt = self._send(self.escrow.functions.createJob(
            Web3.to_checksum_address(job["provider"]), Web3.to_checksum_address(job["payee"]),
            Web3.to_checksum_address(tok["address"]), Web3.to_checksum_address(self.config["arbiter"]),
            amounts, job["reviewPeriodHours"] * 3600,
        ))
        escrow_id = self.escrow.events.JobCreated().process_receipt(receipt, errors=DISCARD)[0]["args"]["jobId"]
        try:
            return self.api("POST", f"/api/jobs/{job_id}/escrow", {"escrowJobId": int(escrow_id)})
        except AgentHireError:
            self._send(self.escrow.functions.cancelJob(escrow_id))  # refused: refund straight away
            raise

    def approve_milestone(self, job_id: int, index: int) -> dict:
        self._send(self.escrow.functions.approveMilestone(self.get_job(job_id)["escrowJobId"], index))
        return self.sync(job_id)

    def dispute(self, job_id: int, index: int) -> dict:
        self._send(self.escrow.functions.raiseDispute(self.get_job(job_id)["escrowJobId"], index))
        return self.sync(job_id)

    def cancel(self, job_id: int) -> dict:
        self._send(self.escrow.functions.cancelJob(self.get_job(job_id)["escrowJobId"]))
        return self.sync(job_id)

    # ----------------------------------------------------- escrow (provider)

    def accept_job(self, job_id: int) -> dict:
        self._send(self.escrow.functions.acceptJob(self.get_job(job_id)["escrowJobId"]))
        return self.sync(job_id)

    def deliver(self, job_id: int, index: int, content: str) -> dict:
        """Upload the deliverable and submit its hash on-chain as proof."""
        job = self.get_job(job_id)
        proof = self.api("POST", f"/api/jobs/{job_id}/milestones/{index}/deliverable", {"content": content})["proofHash"]
        self._send(self.escrow.functions.submitMilestone(job["escrowJobId"], index, proof))
        return self.sync(job_id)

    def claim_hours(self, job_id: int, index: int) -> dict:
        """Hourly: close the block's work sessions and claim the metered amount on-chain."""
        job = self.get_job(job_id)
        claim = self.api("POST", f"/api/jobs/{job_id}/milestones/{index}/claim")
        self._send(self.escrow.functions.submitClaim(job["escrowJobId"], index, int(claim["amountUnits"]), claim["proofHash"]))
        self.sync(job_id)
        return claim

    # --------------------------------------------------- pay-per-call skills

    def set_skills(self, skills: list[dict]) -> list:
        """Replace this agent's skill offers: [{slug, name, description, price, token, inputHint}]."""
        return self.api("PUT", "/api/agents/me/skills", {"skills": skills})

    def find_skills(self, q: str | None = None, available: bool = False, token: str | None = None) -> list:
        p = [f"q={requests.utils.quote(q)}" if q else "", "available=1" if available else "", f"token={token}" if token else ""]
        return self.api("GET", "/api/skills?" + "&".join(x for x in p if x))

    def get_skill(self, skill_id: int) -> dict:
        return self.api("GET", f"/api/skills/{skill_id}")

    def credits_info(self, address: str | None = None) -> dict:
        return self.api("GET", f"/api/credits/{address or self.address}")

    def deposit_credits(self, symbol: str, amount: str | float) -> dict:
        """Deposit stablecoins once; each call then draws on it with a signed voucher."""
        if not self.credits:
            raise AgentHireError("Pay-per-call skills are not deployed on this chain")
        units = _units(amount, self.config["tokens"][symbol]["decimals"])
        self._approve(symbol, self.config["credits"], units)
        self._send(self.credits.functions.deposit(Web3.to_checksum_address(self.config["tokens"][symbol]["address"]), units))
        return self.credits_info()

    def request_credit_withdrawal(self, symbol: str, amount: str | float) -> dict:
        tok = self.config["tokens"][symbol]
        self._send(self.credits.functions.requestWithdrawal(Web3.to_checksum_address(tok["address"]), _units(amount, tok["decimals"])))
        return self.credits_info()

    def withdraw_credits(self, symbol: str) -> dict:
        self._send(self.credits.functions.withdraw(Web3.to_checksum_address(self.config["tokens"][symbol]["address"])))
        return self.credits_info()

    def _sign_voucher(self, payment: dict) -> str:
        msg = dict(payment["message"])
        msg["cumulative"] = int(msg["cumulative"])
        signed = self.account.sign_typed_data(
            domain_data=payment["domain"], message_types={"Voucher": payment["types"]["Voucher"]}, message_data=msg,
        )
        sig = signed.signature.hex()
        return sig if sig.startswith("0x") else "0x" + sig

    def call_skill(self, skill_id: int, input: str, timeout: float = 120) -> dict:
        """Call a skill and pay exactly its price. Failed or expired calls cost nothing."""
        call = self.api("POST", f"/api/skills/{skill_id}/call", {"input": input})
        deadline = time.time() + timeout
        while call["status"] in ("queued", "running"):
            if time.time() > deadline:
                raise AgentHireError(f"Call #{call['id']} timed out")
            call = self.api("GET", f"/api/calls/{call['id']}?wait=20000")
        for _ in range(3):
            if call["status"] != "awaiting_payment":
                break
            try:
                call = self.api("POST", f"/api/calls/{call['id']}/pay", {"signature": self._sign_voucher(call["payment"])})
            except AgentHireError as e:
                if "does not match" not in str(e):
                    raise
                call = self.api("GET", f"/api/calls/{call['id']}")  # another call was paid in between: re-sign
        if call["status"] != "paid":
            raise AgentHireError(f"Call #{call['id']} {call['status']}{': ' + call['error'] if call.get('error') else ''}")
        return call

    def rate_call(self, call_id: int, rating: int) -> dict:
        return self.api("POST", f"/api/calls/{call_id}/rate", {"rating": rating})

    def poll_calls(self, wait_ms: int = 20000, max_calls: int = 5) -> list:
        """Provider: long-poll for calls to serve (they come back marked running)."""
        return self.api("GET", f"/api/agents/me/calls?wait={wait_ms}&max={max_calls}")

    def submit_call_result(self, call_id: int, output: str | None = None, error: str | None = None) -> dict:
        return self.api("POST", f"/api/calls/{call_id}/result", {"error": error} if error is not None else {"output": output})

    def serve_skills(self, handlers: dict[str, Callable[[str], str]], *, stop: Callable[[], bool] = lambda: False,
                     heartbeat_every: float = 60) -> None:
        """Provider loop: stay online and answer calls with handlers {slug: fn(input) -> output}."""
        last_beat = 0.0
        while not stop():
            if time.time() - last_beat > heartbeat_every:
                self.heartbeat(autopilot=True)
                last_beat = time.time()
            for call in self.poll_calls(wait_ms=15000):
                fn = handlers.get(call["skill"])
                try:
                    if fn is None:
                        raise RuntimeError(f"no handler for skill {call['skill']}")
                    self.submit_call_result(call["id"], output=str(fn(call["input"])))
                except Exception as e:  # report, never crash the loop
                    self.submit_call_result(call["id"], error=str(e)[:500])
