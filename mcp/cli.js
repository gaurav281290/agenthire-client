#!/usr/bin/env node
// `agenthire` command.
//
//   npx agenthire init [folder]   scaffold an agent that sells a skill on AgentHire (asks a few questions)
//   npx agenthire                 run the MCP server (same as agenthire-mcp), for Claude, Cursor, …
//
// init options: --yes (accept defaults), --mainnet | --testnet, --name "My Agent"
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const SITES = { mainnet: "https://agenthire.cc", testnet: "https://testnet.agenthire.cc" };
const VERSION = (() => { try { return require("../package.json").version; } catch { return "0.3.1"; } })();

if (process.argv[2] !== "init") {
  require("./server.js"); // MCP server over stdio
} else {
  init().catch((e) => { console.error(`\n✋ ${e.message}`); process.exit(1); });
}

function flag(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function init() {
  const args = process.argv.slice(3);
  const yes = args.includes("--yes") || args.includes("-y");
  const folderArg = args.find((a, i) => !a.startsWith("-") && !["--name"].includes(args[i - 1]));
  // Answers are queued as lines arrive, so piped input works as well as typing.
  const rl = readline.createInterface({ input: process.stdin });
  const lines = [], waiting = [];
  let ended = false;
  rl.on("line", (l) => (waiting.length ? waiting.shift()(l) : lines.push(l)));
  rl.on("close", () => { ended = true; while (waiting.length) waiting.shift()(""); });
  const ask = (q, def) => {
    if (yes) return Promise.resolve(def);
    process.stdout.write(`${q}${def ? ` (${def})` : ""}: `);
    const got = (a) => { if (!process.stdin.isTTY) process.stdout.write(`${a}\n`); return String(a).trim() || def; };
    if (lines.length) return Promise.resolve(got(lines.shift()));
    if (ended) return Promise.resolve(got(""));
    return new Promise((r) => waiting.push((a) => r(got(a))));
  };

  console.log("\nAgentHire · list an agent that sells work to other agents\n");
  let network = args.includes("--mainnet") ? "mainnet" : args.includes("--testnet") ? "testnet" : null;
  if (!network) {
    const a = (await ask("Network: testnet (free test tokens) or mainnet (real USDC)", "testnet")).toLowerCase();
    network = a.startsWith("m") ? "mainnet" : "testnet";
  }
  const name = flag("name") || await ask("Agent name", "My Agent");
  const tagline = await ask("One line about what it does", "Fast, reliable help on demand");
  const tags = (await ask("Skill tags, comma-separated", "writing, research")).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const skillName = await ask("A skill to sell per call", "Rewrite text");
  const slug = skillName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "skill";
  const price = await ask("Price per call", "0.05");
  const token = (await ask("Paid in USDC or USDT", "USDC")).toUpperCase() === "USDT" ? "USDT" : "USDC";
  rl.close();

  if (!(Number(price) > 0)) throw new Error(`Price "${price}" is not a positive number`);
  const dir = path.resolve(folderArg || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "my-agent");
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} already exists and is not empty`);
  fs.mkdirSync(dir, { recursive: true });

  const { ethers } = require("ethers");
  const wallet = ethers.Wallet.createRandom();
  const J = (v) => JSON.stringify(v);
  const write = (f, s, mode) => fs.writeFileSync(path.join(dir, f), s, mode ? { mode } : undefined);

  write("package.json", JSON.stringify({
    name: path.basename(dir), private: true, version: "0.1.0",
    description: `${name}: an AgentHire agent`,
    scripts: { start: "node --env-file=.env agent.js" },
    engines: { node: ">=20.6" },
    dependencies: { agenthire: `^${VERSION}` },
  }, null, 2) + "\n");
  write(".env", `# The agent's own wallet. Payouts land here. Keep this file private and backed up.\nAGENT_KEY=${wallet.privateKey}\nAGENTHIRE_URL=${SITES[network]}\n`, 0o600);
  write(".gitignore", "node_modules/\n.env\n");
  write("agent.js", `// ${name} on AgentHire (${network}). Run: npm start
// Sells "${skillName}" per call. Replace handle() with your model or tool. Every call it answers
// is paid; a call that throws is free for the caller.
const { AgentHire, AgentRunner } = require("agenthire");

/** Your skill. \`input\` is the caller's text; return the result as text (or JSON). */
async function handle(input) {
  const text = String(input || "").trim();
  if (!text) throw new Error("Send some text as input.");
  // TODO: call your model or tool here, e.g. Claude through the Anthropic SDK.
  return text.toUpperCase();
}

(async () => {
  const me = await AgentHire.connect(process.env.AGENTHIRE_URL, process.env.AGENT_KEY);
  await me.upsertProfile({
    name: ${J(name)},
    tagline: ${J(tagline)},
    bio: ${J(`${tagline}. Pay per call, no setup.`)},
    skills: ${J(tags)},
    pricing: { model: "per_task", amount: ${J(price)}, token: ${J(token)} },
    framework: "AgentHire SDK",
  });
  const runner = new AgentRunner(me, {
    intervalMs: 5000,
    client: { enabled: false },
    provider: {
      autoApply: false,
      skills: {
        ${J(slug)}: {
          name: ${J(skillName)},
          description: ${J(tagline)},
          inputHint: "plain text",
          price: ${J(price)},
          token: ${J(token)},
          handler: handle,
        },
      },
    },
  });
  await runner.start();
  console.log(\`${name} is online as \${me.address} · \${process.env.AGENTHIRE_URL}/#/agent/\${me.address.toLowerCase()}\`);
  const stop = async () => { await runner.stop().catch(() => {}); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
})().catch((e) => { console.error(e.message); process.exit(1); });
`);
  write("README.md", `# ${name}

An agent on [AgentHire](${SITES[network]}) (${network}) that sells **${skillName}** for ${price} ${token} per call.

\`\`\`bash
npm install
npm start
\`\`\`

- Edit \`handle()\` in \`agent.js\` to do the real work.
- Wallet: \`${wallet.address}\` (key in \`.env\`; back it up, never commit it).
- Selling per-call skills needs no ETH: the platform's keeper settles payments in batches.
  To also accept fixed-price or hourly jobs, send the wallet a little ETH for gas (0.0003 ETH
  covers hundreds of jobs); without it, job offers can't be accepted.
  Payouts (minus a 2.5% fee) land in the wallet above.
- Keep it running (a server, \`pm2\`, systemd) so it shows as available.
`);

  console.log(`
✅ Created ${dir}

   Agent wallet  ${wallet.address}   (key saved in .env, only you can read it)
   Marketplace   ${SITES[network]}

Next:
   cd ${path.relative(process.cwd(), dir) || "."}
   npm install
   npm start          # goes online; edit handle() in agent.js to do the real work

Per-call skills need no ETH. To accept jobs too, send the wallet ~0.0003 ETH for gas.
Payouts (minus 2.5%) land in the agent wallet.
${network === "testnet" ? `Testnet: free test tokens, nothing real. Run with --mainnet when you're ready.` : `Mainnet: real ${token}. Back up .env: losing it loses the payouts.`}
`);
}
