import { createHash, timingSafeEqual } from "node:crypto";
import { type Config, isLoopback } from "./config.ts";
import { errorPage, loginPage } from "./login-page.ts";
import type { GrantData, OAuthClient, Store } from "./store.ts";
import type { Credentials, WuzapiClient } from "./wuzapi.ts";

const CODE_TTL = 60;
const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 86400;
const AUTHORIZE_PARAMS = [
  "response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource",
];
const FORBIDDEN_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:"]);

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

const oauthError = (error: string, description: string, status = 400) =>
  json({ error, error_description: description }, status);

function isAllowedRedirect(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.hash || url.username || url.password || FORBIDDEN_SCHEMES.has(url.protocol)) return false;
  return url.protocol !== "http:" || isLoopback(url);
}

/** Comparação exata, exceto pela porta em loopback (RFC 8252, seção 7.3). */
function matchesRedirect(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  if (!URL.canParse(requested)) return false;
  const a = new URL(registered);
  const b = new URL(requested);
  if (a.protocol !== "http:" || !isLoopback(a)) return false;
  a.port = b.port = "";
  return a.href === b.href;
}

/** Janela fixa por minuto, global ao processo. */
class RateLimit {
  private count = 0;
  private resetAt = 0;
  constructor(private readonly max: number) {}
  exceeded() {
    if (Date.now() >= this.resetAt) this.count = 0;
    return this.count >= this.max;
  }
  hit() {
    if (Date.now() >= this.resetAt) {
      this.count = 0;
      this.resetAt = Date.now() + 60_000;
    }
    this.count++;
  }
}

export class OAuthServer {
  readonly resource: string;
  readonly resourceMetadataUrl: string;
  private readonly registrations = new RateLimit(60);
  private readonly failedLogins = new RateLimit(20);

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly wuzapi: WuzapiClient,
  ) {
    this.resource = `${config.publicUrl}/mcp`;
    this.resourceMetadataUrl = `${config.publicUrl}/.well-known/oauth-protected-resource/mcp`;
  }

  protectedResourceMetadata = () =>
    json({
      resource: this.resource,
      authorization_servers: [this.config.publicUrl],
      bearer_methods_supported: ["header"],
      scopes_supported: ["wuzapi", "admin"],
      resource_name: "WuzAPI MCP",
    });

  authorizationServerMetadata = () => {
    const base = this.config.publicUrl;
    return json({
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      revocation_endpoint: `${base}/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["wuzapi", "admin"],
      authorization_response_iss_parameter_supported: true,
    });
  };

  /** Registro dinâmico de clientes (RFC 7591); todos são públicos e usam PKCE. */
  register = async (req: Request) => {
    if (this.registrations.exceeded()) return oauthError("temporarily_unavailable", "Muitos registros; tente em um minuto", 429);
    this.registrations.hit();
    let body: any;
    try {
      body = await req.json();
    } catch {
      return oauthError("invalid_client_metadata", "JSON inválido");
    }
    const uris = body?.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => isAllowedRedirect(u) && u.length <= 2000)) {
      return oauthError("invalid_redirect_uri", "redirect_uris deve usar https, loopback ou um esquema de aplicativo");
    }
    const name = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : "Cliente MCP";
    this.store.purge();
    const client = this.store.createClient(name, uris);
    return json(
      {
        client_id: client.id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: client.name,
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
    );
  };

  authorizeForm = (req: Request) => {
    const checked = this.checkAuthorize(new URL(req.url).searchParams);
    if (checked instanceof Response) return checked;
    return loginPage({ clientName: checked.client.name, redirectUri: checked.redirectUri, hidden: checked.hidden });
  };

  authorizeSubmit = async (req: Request) => {
    const form = await this.readForm(req);
    if (!form) return errorPage("Formulário inválido");
    const checked = this.checkAuthorize(form);
    if (checked instanceof Response) return checked;
    const { client, redirectUri, hidden } = checked;
    const retry = (error: string, status: number) =>
      loginPage({ clientName: client.name, redirectUri, hidden, error, status });

    const creds: Credentials = {
      userToken: form.get("user_token")?.trim() || undefined,
      adminToken: form.get("admin_token")?.trim() || undefined,
    };
    if (!creds.userToken && !creds.adminToken) return retry("Informe ao menos um token.", 400);
    // Tokens vão em cabeçalhos HTTP, que só aceitam ASCII visível.
    if (!Object.values(creds).every((t) => !t || /^[\x21-\x7e]+$/.test(t))) return retry("O token contém caracteres inválidos.", 400);
    if (this.failedLogins.exceeded()) return retry("Muitas tentativas. Aguarde um minuto.", 429);

    let valid: { user: boolean; admin: boolean };
    try {
      valid = await this.wuzapi.verify(creds);
    } catch (error) {
      console.error("Falha ao validar token no WuzAPI:", error instanceof Error ? error.message : error);
      return retry("Não foi possível validar o token: o WuzAPI não respondeu como esperado.", 502);
    }
    if (!valid.user || !valid.admin) {
      this.failedLogins.hit();
      return retry(valid.user ? "Token de administrador inválido." : "Token de usuário inválido.", 401);
    }

    const scope = [creds.userToken && "wuzapi", creds.adminToken && "admin"].filter(Boolean).join(" ");
    const code = this.store.issue(
      "code",
      crypto.randomUUID(),
      client.id,
      { creds, scope, redirectUri, codeChallenge: hidden.code_challenge },
      CODE_TTL,
    );
    return this.redirectBack(redirectUri, { code }, hidden.state);
  };

  token = async (req: Request) => {
    const form = await this.readForm(req);
    if (!form) return oauthError("invalid_request", "Use application/x-www-form-urlencoded");
    const client = this.store.getClient(form.get("client_id") ?? "");
    if (!client) return oauthError("invalid_client", "client_id desconhecido", 401);
    if (!this.isOurResource(form.get("resource"))) return oauthError("invalid_target", "resource desconhecido");

    const grantType = form.get("grant_type");
    if (grantType !== "authorization_code" && grantType !== "refresh_token") {
      return oauthError("unsupported_grant_type", "Use authorization_code ou refresh_token");
    }
    const isCode = grantType === "authorization_code";
    const secret = form.get(isCode ? "code" : "refresh_token") ?? "";
    const grant = this.store.find(isCode ? "code" : "refresh", secret);
    if (!grant || grant.clientId !== client.id) return oauthError("invalid_grant", "Código ou token inválido ou expirado");
    if (grant.used) {
      // Reuso indica vazamento: derruba toda a cadeia de tokens.
      this.store.revokeFamily(grant.family);
      return oauthError("invalid_grant", "Código ou token já utilizado");
    }
    if (isCode) {
      const actual = createHash("sha256").update(form.get("code_verifier") ?? "").digest();
      const expected = Buffer.from(grant.data.codeChallenge ?? "", "base64url");
      const pkceOk = actual.length === expected.length && timingSafeEqual(actual, expected);
      if (!pkceOk || form.get("redirect_uri") !== grant.data.redirectUri) {
        return oauthError("invalid_grant", "code_verifier ou redirect_uri não confere");
      }
    }
    // Sem await entre find e markUsed: o consumo é atômico neste processo.
    this.store.markUsed(secret);
    this.store.purge();

    const data: GrantData = { creds: grant.data.creds, scope: grant.data.scope };
    return json({
      access_token: this.store.issue("access", grant.family, client.id, data, ACCESS_TTL),
      token_type: "Bearer",
      expires_in: ACCESS_TTL,
      refresh_token: this.store.issue("refresh", grant.family, client.id, data, REFRESH_TTL),
      scope: data.scope,
    });
  };

  revoke = async (req: Request) => {
    const form = await this.readForm(req);
    const token = form?.get("token");
    if (!form || !token) return oauthError("invalid_request", "token ausente");
    const grant = this.store.find("refresh", token) ?? this.store.find("access", token);
    if (grant && grant.clientId === form.get("client_id")) this.store.revokeFamily(grant.family);
    return new Response(null, { status: 200 });
  };

  /** Devolve as credenciais do WuzAPI da requisição, ou a resposta 401 que inicia o OAuth. */
  authenticate(req: Request): Credentials | Response {
    const token = /^Bearer ([\w-]+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    const grant = token ? this.store.find("access", token) : null;
    if (grant) return grant.data.creds;
    const challenge = `Bearer ${token ? 'error="invalid_token", ' : ""}resource_metadata="${this.resourceMetadataUrl}"`;
    return json({ error: token ? "invalid_token" : "unauthorized" }, 401, { "WWW-Authenticate": challenge });
  }

  private checkAuthorize(params: URLSearchParams) {
    const client: OAuthClient | null = this.store.getClient(params.get("client_id") ?? "");
    if (!client) return errorPage("Aplicativo não registrado. Remova a conexão no cliente MCP e adicione-a de novo.");
    const redirectUri = params.get("redirect_uri") ?? "";
    // Sem um redirect_uri confiável, o erro é exibido aqui e nunca redirecionado.
    if (!client.redirectUris.some((uri) => matchesRedirect(uri, redirectUri))) {
      return errorPage("O endereço de retorno não corresponde ao registrado pelo aplicativo.");
    }
    const hidden: Record<string, string> = {};
    for (const name of AUTHORIZE_PARAMS) {
      const value = params.get(name);
      if (value !== null) hidden[name] = value;
    }
    const fail = (error: string, description: string) =>
      this.redirectBack(redirectUri, { error, error_description: description }, hidden.state);
    if (hidden.response_type !== "code") return fail("unsupported_response_type", "Use response_type=code");
    if (hidden.code_challenge_method !== "S256" || !/^[\w-]{43}$/.test(hidden.code_challenge ?? "")) {
      return fail("invalid_request", "PKCE com S256 e obrigatorio");
    }
    if (!this.isOurResource(params.get("resource"))) return fail("invalid_target", "resource desconhecido");
    return { client, redirectUri, hidden };
  }

  private isOurResource(value: string | null) {
    if (value === null) return true;
    const normalized = value.replace(/\/$/, "");
    return normalized === this.resource || normalized === this.config.publicUrl;
  }

  private redirectBack(redirectUri: string, params: Record<string, string>, state?: string) {
    const url = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (state !== undefined) url.searchParams.set("state", state);
    url.searchParams.set("iss", this.config.publicUrl);
    return new Response(null, {
      status: 303,
      headers: { Location: url.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
    });
  }

  private async readForm(req: Request): Promise<URLSearchParams | null> {
    if (!req.headers.get("content-type")?.toLowerCase().startsWith("application/x-www-form-urlencoded")) return null;
    return new URLSearchParams(await req.text());
  }
}
