import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Config } from "./config.ts";
import { ToolCatalog } from "./mcp.ts";
import { OAuthServer } from "./oauth.ts";
import { loadOperations } from "./openapi.ts";
import { Store } from "./store.ts";
import { WuzapiClient } from "./wuzapi.ts";

/** Mídias chegam em base64 dentro do JSON-RPC. */
const MAX_BODY = 128 * 1024 * 1024;

// Seguro com origem "*": a autenticação é por cabeçalho Bearer, nunca por cookie.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
};

type Handler = (req: Request) => Response | Promise<Response>;

const cors =
  (handler: Handler): Handler =>
  async (req) => {
    const res = await handler(req);
    for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
    return res;
  };
const preflight: Handler = () => new Response(null, { status: 204, headers: CORS });

export async function startServer(config: Config) {
  const store = new Store(config.databasePath);
  const wuzapi = new WuzapiClient(config.wuzapiUrl);
  const oauth = new OAuthServer(config, store, wuzapi);
  const operations = await loadOperations(config.specPath, config.tags);
  const catalog = new ToolCatalog(operations, wuzapi);

  const mcp: Handler = async (req) => {
    const creds = oauth.authenticate(req);
    if (creds instanceof Response) return creds;
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    // Sem sessão: cada requisição traz seu token e recebe um servidor próprio.
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MAX_BODY,
    });
    await catalog.createServer(creds).connect(transport);
    return transport.handleRequest(req);
  };

  const resourceMetadata = { GET: cors(oauth.protectedResourceMetadata), OPTIONS: preflight };
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: MAX_BODY,
    idleTimeout: 180, // acima do tempo limite das chamadas ao WuzAPI
    routes: {
      "/.well-known/oauth-protected-resource": resourceMetadata,
      "/.well-known/oauth-protected-resource/mcp": resourceMetadata,
      "/.well-known/oauth-authorization-server": { GET: cors(oauth.authorizationServerMetadata), OPTIONS: preflight },
      "/register": { POST: cors(oauth.register), OPTIONS: preflight },
      "/token": { POST: cors(oauth.token), OPTIONS: preflight },
      "/revoke": { POST: cors(oauth.revoke), OPTIONS: preflight },
      "/authorize": { GET: oauth.authorizeForm, POST: oauth.authorizeSubmit },
      "/mcp": { GET: cors(mcp), POST: cors(mcp), DELETE: cors(mcp), OPTIONS: preflight },
    },
    fetch: () => new Response("Not found", { status: 404 }),
    error(error) {
      console.error("Erro interno:", error.message);
      return new Response("Internal error", { status: 500 });
    },
  });

  return {
    server,
    toolCount: operations.length,
    async stop() {
      await server.stop(true);
      store.close();
    },
  };
}
