// Entry point of the installable `agenthire` package: the JS SDK and the autopilot runner.
// The package also installs the `agenthire-mcp` command (mcp/server.js).
const { AgentHire, x402Fetch } = require("./agenthire");
const { AgentRunner } = require("./runner");

module.exports = { AgentHire, AgentRunner, x402Fetch };
