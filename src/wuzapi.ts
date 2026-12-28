import type { Operation } from "./openapi.ts";

export interface Credentials {
  userToken?: string;
  adminToken?: string;
}

export interface WuzapiResult {
  ok: boolean;
  status: number;
  /** JSON decodificado, ou texto quando a resposta não é JSON. */
  data: unknown;
}

// A conversão de voz pode levar 45 s no servidor; mídias grandes também demoram.
const TIMEOUT_MS = 120_000;

function authHeaders(auth: Operation["auth"], creds: Credentials): Record<string, string> {
  if (auth === "none") return {};
  const token = auth === "admin" ? creds.adminToken : creds.userToken;
  if (!token) throw new Error("Esta conexão não tem a credencial exigida por esta operação");
  return auth === "admin" ? { Authorization: token } : { token };
}

function decodeAudio(value: string): File {
  const match = /^data:([^;,]+)[^,]*;base64,(.*)$/s.exec(value);
  const mime = match?.[1] ?? "application/octet-stream";
  const encoded = (match?.[2] ?? value).replace(/\s/g, "");
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error("Audio não é base64 válido");
  return new File([Buffer.from(encoded, "base64")], "recording", { type: mime });
}

export class WuzapiClient {
  constructor(private readonly baseUrl: string) {}

  async call(op: Operation, args: Record<string, unknown>, creds: Credentials, signal?: AbortSignal) {
    const rest = { ...args };
    let path = op.path;
    for (const name of op.pathParams) {
      const value = String(rest[name] ?? "");
      // "." e ".." seriam normalizados pela URL e mudariam o endpoint chamado.
      if (!value || value === "." || value === "..") throw new Error(`Valor inválido para ${name}`);
      path = path.replace(`{${name}}`, () => encodeURIComponent(value));
      delete rest[name];
    }

    const query = new URLSearchParams();
    for (const name of op.queryParams) {
      if (rest[name] !== undefined) query.set(name, String(rest[name]));
      delete rest[name];
    }

    const headers = authHeaders(op.auth, creds);
    let body: string | FormData | undefined;
    if (op.body === "json") {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(rest);
    } else if (op.body === "multipart") {
      body = new FormData();
      for (const [name, value] of Object.entries(rest)) {
        if (name === "Audio") body.set(name, decodeAudio(String(value)));
        else body.set(name, String(value));
      }
    }
    return this.request(op.method, path + (query.size ? `?${query}` : ""), headers, body, signal);
  }

  /** Confere cada token informado contra um endpoint de leitura que não depende da sessão do WhatsApp. */
  async verify(creds: Credentials): Promise<{ user: boolean; admin: boolean }> {
    const check = async (path: string, headers: Record<string, string>) => {
      const res = await this.request("GET", path, headers);
      if (res.status === 401 || res.status === 403) return false;
      const success = (res.data as { success?: unknown } | null)?.success;
      if (!res.ok || success !== true) throw new Error(`WuzAPI respondeu ${res.status} ao validar o token`);
      return true;
    };
    const [user, admin] = await Promise.all([
      creds.userToken ? check("/webhook", authHeaders("user", creds)) : true,
      creds.adminToken ? check("/admin/users", authHeaders("admin", creds)) : true,
    ]);
    return { user, admin };
  }

  private async request(
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: string | FormData,
    signal?: AbortSignal,
  ): Promise<WuzapiResult> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const res = await fetch(this.baseUrl + path, {
      method,
      headers,
      body,
      redirect: "error", // não repassa o token a outro host
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await res.text();
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {}
    return { ok: res.ok, status: res.status, data };
  }
}
