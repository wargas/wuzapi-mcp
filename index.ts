import { loadConfig } from "./src/config.ts";
import { startServer } from "./src/server.ts";

const config = loadConfig();
const { server, toolCount } = await startServer(config);
console.log(`wuzapi-mcp em ${server.url} (${toolCount} ferramentas)`);
console.log(`Endpoint MCP: ${config.publicUrl}/mcp`);
console.log(`WuzAPI: ${config.wuzapiUrl}`);
