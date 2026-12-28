export interface Config {
  /** URL base da API do WuzAPI, sem barra final. */
  wuzapiUrl: string;
  /** Origem pública deste servidor (issuer do OAuth), sem barra final. */
  publicUrl: string;
  host: string;
  port: number;
  databasePath: string;
  specPath: string;
  /** Tags da spec a expor; undefined expõe todas. */
  tags?: string[];
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export const isLoopback = (url: URL) => LOOPBACK.has(url.hostname);

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const port = Number(env.PORT || 8765);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT inválida");

  const wuzapi = new URL(env.WUZAPI_URL || "http://localhost:8080");
  if (!/^https?:$/.test(wuzapi.protocol)) throw new Error("WUZAPI_URL deve ser http(s)");

  const pub = new URL(env.PUBLIC_URL || `http://localhost:${port}`);
  if (pub.protocol !== "https:" && !(pub.protocol === "http:" && isLoopback(pub))) {
    throw new Error("PUBLIC_URL deve usar https (http só é aceito em localhost)");
  }
  if (pub.pathname !== "/" || pub.search || pub.hash) {
    throw new Error("PUBLIC_URL deve conter apenas a origem, sem caminho");
  }

  const tags = env.WUZAPI_TAGS?.split(",").map((t) => t.trim()).filter(Boolean);
  return {
    wuzapiUrl: wuzapi.href.replace(/\/+$/, ""),
    publicUrl: pub.origin,
    host: env.HOST || "127.0.0.1",
    port,
    databasePath: env.DATABASE_PATH || "wuzapi-mcp.sqlite",
    specPath: `${import.meta.dir}/../spec.yml`,
    tags: tags?.length ? tags : undefined,
  };
}
