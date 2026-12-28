import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Ajv } from "ajv";
import { loadConfig } from "../src/config.ts";
import { loadOperations } from "../src/openapi.ts";
import { startServer } from "../src/server.ts";

const REDIRECT = "http://localhost:9999/callback";
const seen: { method: string; path: string; headers: Headers; body: string; form?: FormData }[] = [];

// WuzAPI falso, com a mesma autenticação por cabeçalho da API real.
const wuzapi = Bun.serve({
  port: 0,
  async fetch(req) {
    const { pathname, search } = new URL(req.url);
    const multipart = req.headers.get("content-type")?.startsWith("multipart/");
    const form = multipart ? ((await req.formData()) as FormData) : undefined;
    seen.push({ method: req.method, path: pathname + search, headers: req.headers, body: form ? "" : await req.text(), form });
    const ok = pathname.startsWith("/admin")
      ? req.headers.get("authorization") === "admin-secret"
      : req.headers.get("token") === "user-secret";
    if (!ok) return Response.json({ code: 401, success: false, error: "unauthorized" }, { status: 401 });
    if (pathname === "/session/qr") return Response.json({ code: 200, success: true, data: { QRCode: "data:image/png;base64,QUJD" } });
    if (pathname === "/group/list") return Response.json({ code: 500, success: false, error: "no session" }, { status: 500 });
    return Response.json({ code: 200, success: true, data: {} });
  },
});

let app: Awaited<ReturnType<typeof startServer>>;
let base: string;

beforeAll(async () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  app = await startServer({
    ...loadConfig({ WUZAPI_URL: wuzapi.url.href, PORT: String(port) }),
    databasePath: ":memory:",
  });
  base = `http://localhost:${port}`;
});
afterAll(async () => {
  await app.stop();
  await wuzapi.stop(true);
});

/** Faz login como o navegador faria: abre a página, reenvia os campos ocultos e lê o redirecionamento. */
async function login(authorizeUrl: URL, tokens: Record<string, string>) {
  const page = await fetch(authorizeUrl);
  expect(page.status).toBe(200);
  const form = new URLSearchParams(tokens);
  await new HTMLRewriter()
    .on("input[type=hidden]", { element: (el) => form.set(el.getAttribute("name")!, el.getAttribute("value")!.replaceAll("&quot;", '"').replaceAll("&amp;", "&")) })
    .transform(page)
    .text();
  return fetch(`${base}/authorize`, { method: "POST", body: form, redirect: "manual" });
}

/** Percorre o fluxo OAuth completo com o cliente oficial do SDK. */
async function connect(tokens: Record<string, string>) {
  const saved: any = {};
  const provider: OAuthClientProvider = {
    redirectUrl: REDIRECT,
    clientMetadata: { client_name: "Teste", redirect_uris: [REDIRECT] },
    clientInformation: () => saved.client,
    saveClientInformation: (c) => void (saved.client = c),
    tokens: () => saved.tokens,
    saveTokens: (t) => void (saved.tokens = t),
    redirectToAuthorization: (url) => void (saved.url = url),
    saveCodeVerifier: (v) => void (saved.verifier = v),
    codeVerifier: () => saved.verifier,
  };
  const url = new URL(`${base}/mcp`);
  const first = new StreamableHTTPClientTransport(url, { authProvider: provider });
  await expect(new Client({ name: "t", version: "1" }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
  const res = await login(saved.url, tokens);
  expect(res.status).toBe(303);
  const callback = new URL(res.headers.get("location")!);
  const code = callback.searchParams.get("code")!;
  await first.finishAuth(code);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
  return { client, saved, code };
}

const postToken = (body: Record<string, string>) => fetch(`${base}/token`, { method: "POST", body: new URLSearchParams(body) });

test("todas as operações da spec geram esquemas válidos", async () => {
  const spec: any = Bun.YAML.parse(await Bun.file("spec.yml").text());
  const expected = Object.values<any>(spec.paths).flatMap((p) => Object.keys(p)).length;
  const ops = await loadOperations("spec.yml");
  expect(ops).toHaveLength(expected);
  const ajv = new Ajv({ strict: false, validateSchema: true });
  for (const op of ops) {
    expect(op.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(() => ajv.compile(op.inputSchema)).not.toThrow();
    expect(JSON.stringify(op.inputSchema)).not.toContain("$ref");
    for (const name of op.inputSchema.required ?? []) expect(op.inputSchema.properties).toHaveProperty(name);
  }
  const props = (name: string) => ops.find((o) => o.name === name)!.inputSchema.properties;
  expect(props("post_user_check").Phone.type).toBe("array");
  expect(props("post_user_avatar").Preview.type).toBe("boolean");
  expect(props("post_chat_send_location").Latitude.type).toBe("number");
  expect(props("post_chat_send_template").Buttons.items.properties.Type.enum).toEqual(["quickreply", "url", "call"]);
});

test("WUZAPI_TAGS filtra e rejeita tag desconhecida", async () => {
  expect((await loadOperations("spec.yml", ["group"])).every((o) => o.tag === "Group")).toBe(true);
  expect(loadOperations("spec.yml", ["nada"])).rejects.toThrow("Tag desconhecida");
});

test("PUBLIC_URL exige https fora de localhost", () => {
  expect(() => loadConfig({ PUBLIC_URL: "http://exemplo.com" })).toThrow("https");
});

test("/mcp sem token responde 401 com os metadados do OAuth", async () => {
  const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
  expect(res.status).toBe(401);
  expect(res.headers.get("www-authenticate")).toContain(`${base}/.well-known/oauth-protected-resource/mcp`);
});

test("fluxo OAuth e chamadas de ferramentas", async () => {
  const { client } = await connect({ user_token: "user-secret" });
  const { tools } = await client.listTools();
  expect(tools.some((t) => t.name === "post_chat_send_text")).toBe(true);
  expect(tools.some((t) => t.name.includes("admin"))).toBe(false);

  await client.callTool({ name: "post_chat_send_text", arguments: { Phone: "5511", Body: "oi" } });
  const sent = seen.at(-1)!;
  expect([sent.method, sent.path, sent.headers.get("token")]).toEqual(["POST", "/chat/send/text", "user-secret"]);
  expect(JSON.parse(sent.body)).toEqual({ Phone: "5511", Body: "oi" });

  await client.callTool({ name: "get_chat_messages", arguments: { chat_jid: "7@lid", limit: 5 } });
  expect(seen.at(-1)!.path).toBe("/chat/messages?chat_jid=7%40lid&limit=5");

  await client.callTool({ name: "post_chat_send_voice", arguments: { Phone: "5511", Audio: "data:audio/webm;codecs=opus;base64,QUJD" } });
  expect(await (seen.at(-1)!.form!.get("Audio") as File).text()).toBe("ABC");

  const qr: any = await client.callTool({ name: "get_session_qr" });
  expect(qr.content[1]).toEqual({ type: "image", data: "QUJD", mimeType: "image/png" });

  const failed: any = await client.callTool({ name: "get_group_list" });
  expect(failed.isError).toBe(true);
  expect(failed.content[0].text).toContain("no session");

  const count = seen.length;
  const invalid: any = await client.callTool({ name: "post_chat_send_text", arguments: { Phone: "5511" } });
  expect(invalid.isError).toBe(true);
  expect(seen.length).toBe(count);
  await client.close();
});

test("token de administrador libera as ferramentas admin, sem travessia de caminho", async () => {
  const { client } = await connect({ admin_token: "admin-secret" });
  const { tools } = await client.listTools();
  expect(tools.some((t) => t.name === "post_chat_send_text")).toBe(false);
  await client.callTool({ name: "delete_admin_users_id", arguments: { id: "a/b" } });
  expect(seen.at(-1)!.path).toBe("/admin/users/a%2Fb");
  const count = seen.length;
  const bad: any = await client.callTool({ name: "delete_admin_users_id_full", arguments: { id: ".." } });
  expect(bad.isError).toBe(true);
  expect(seen.length).toBe(count);
  await client.close();
});

test("refresh rotaciona, e o reuso revoga toda a cadeia", async () => {
  const { client, saved } = await connect({ user_token: "user-secret" });
  await client.close();
  const refresh = (token: string) =>
    postToken({ grant_type: "refresh_token", refresh_token: token, client_id: saved.client.client_id });
  const rotated: any = await (await refresh(saved.tokens.refresh_token)).json();
  expect(rotated.access_token).toBeString();
  expect((await refresh(saved.tokens.refresh_token)).status).toBe(400);
  expect((await refresh(rotated.refresh_token)).status).toBe(400);
  const res = await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${rotated.access_token}` } });
  expect(res.status).toBe(401);
});

test("código é de uso único e revogação encerra o acesso", async () => {
  const a = await connect({ user_token: "user-secret" });
  const replay = await postToken({
    grant_type: "authorization_code", code: a.code, client_id: a.saved.client.client_id,
    code_verifier: a.saved.verifier, redirect_uri: REDIRECT,
  });
  expect(replay.status).toBe(400);
  await expect(a.client.listTools()).rejects.toThrow();

  const b = await connect({ user_token: "user-secret" });
  await fetch(`${base}/revoke`, {
    method: "POST",
    body: new URLSearchParams({ token: b.saved.tokens.access_token, client_id: b.saved.client.client_id }),
  });
  await expect(b.client.listTools()).rejects.toThrow();
});

test("login e autorização rejeitam entradas inválidas", async () => {
  const register = (uri: string) =>
    fetch(`${base}/register`, { method: "POST", body: JSON.stringify({ client_name: "<b>x</b>", redirect_uris: [uri] }) });
  for (const uri of ["javascript:alert(1)", "http://evil.com/cb", "nada"]) expect((await register(uri)).status).toBe(400);

  const { client_id }: any = await (await register(REDIRECT)).json();
  const url = new URL(`${base}/authorize`);
  const challenge = new Bun.CryptoHasher("sha256").update("certo").digest("base64url");
  url.search = new URLSearchParams({
    response_type: "code", client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: 'a"&b',
  }).toString();
  expect(await (await fetch(url)).text()).not.toContain("<b>x</b>");
  expect((await login(url, { user_token: "errado" })).status).toBe(401);
  expect((await login(url, {})).status).toBe(400);

  // Porta diferente em loopback é aceita; outro caminho ou host, não.
  const variant = (redirect: string) => {
    const u = new URL(url);
    u.searchParams.set("redirect_uri", redirect);
    return fetch(u, { redirect: "manual" });
  };
  expect((await variant("http://localhost:1234/callback")).status).toBe(200);
  expect((await variant("http://localhost:9999/outro")).status).toBe(400);
  expect((await variant("https://evil.com/callback")).status).toBe(400);

  const noPkce = new URL(url);
  noPkce.searchParams.delete("code_challenge");
  const redirected = await fetch(noPkce, { redirect: "manual" });
  expect(new URL(redirected.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");

  const res = await login(url, { user_token: "user-secret" });
  const callback = new URL(res.headers.get("location")!);
  expect(callback.searchParams.get("state")).toBe('a"&b');
  const wrong = await postToken({
    grant_type: "authorization_code", code: callback.searchParams.get("code")!, client_id, code_verifier: "errado", redirect_uri: REDIRECT,
  });
  expect(wrong.status).toBe(400);
});
