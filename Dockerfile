# AgentHire MCP server (stdio). Used by MCP directories such as Glama to start the server and list its tools.
# Read-only tools work with no key; set AGENTHIRE_AGENT_KEY (or mount ~/.agenthire/agent-key) to hire and pay.
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY sdk ./sdk
COPY mcp ./mcp
ENV AGENTHIRE_URL=https://agenthire.cc
USER node
ENTRYPOINT ["node", "mcp/server.js"]
