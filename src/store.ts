import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import type { Credentials } from "./wuzapi.ts";

export interface OAuthClient {
  id: string;
  name: string;
  redirectUris: string[];
}

export type GrantKind = "code" | "access" | "refresh";

export interface GrantData {
  creds: Credentials;
  scope: string;
  /** Presentes apenas em códigos de autorização. */
  redirectUri?: string;
  codeChallenge?: string;
}

export interface Grant {
  kind: GrantKind;
  family: string;
  clientId: string;
  used: boolean;
  data: GrantData;
}

const now = () => Math.floor(Date.now() / 1000);
const digest = (purpose: string, secret: string) => createHash("sha256").update(`${purpose}:${secret}`).digest();
const CLIENT_IDLE_SECONDS = 90 * 86400;

/**
 * Persistência do OAuth. Só o hash de cada token é gravado, e as credenciais do WuzAPI são
 * cifradas com uma chave derivada do próprio token: o arquivo do banco, sozinho, não as revela.
 */
export class Store {
  private readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run(`CREATE TABLE IF NOT EXISTS clients (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, last_used INTEGER NOT NULL)`);
    this.db.run(`CREATE TABLE IF NOT EXISTS grants (
      hash BLOB PRIMARY KEY, kind TEXT NOT NULL, family TEXT NOT NULL, client_id TEXT NOT NULL,
      data BLOB NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)`);
    this.db.run("CREATE INDEX IF NOT EXISTS grants_family ON grants (family)");
    this.purge();
  }

  purge() {
    this.db.query("DELETE FROM grants WHERE expires_at <= ?").run(now());
    this.db
      .query("DELETE FROM clients WHERE last_used < ? AND id NOT IN (SELECT client_id FROM grants)")
      .run(now() - CLIENT_IDLE_SECONDS);
  }

  createClient(name: string, redirectUris: string[]): OAuthClient {
    const id = crypto.randomUUID();
    this.db.query("INSERT INTO clients VALUES (?, ?, ?, ?)").run(id, name, JSON.stringify(redirectUris), now());
    return { id, name, redirectUris };
  }

  getClient(id: string): OAuthClient | null {
    const row = this.db
      .query<{ id: string; name: string; redirect_uris: string }, [number, string]>(
        "UPDATE clients SET last_used = ? WHERE id = ? RETURNING id, name, redirect_uris",
      )
      .get(now(), id);
    return row && { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) };
  }

  issue(kind: GrantKind, family: string, clientId: string, data: GrantData, ttlSeconds: number): string {
    const token = randomBytes(32).toString("base64url");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", digest("key", token), iv);
    const sealed = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
    this.db
      .query("INSERT INTO grants (hash, kind, family, client_id, data, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(digest("id", token), kind, family, clientId, Buffer.concat([iv, cipher.getAuthTag(), sealed]), now() + ttlSeconds);
    return token;
  }

  find(kind: GrantKind, token: string): Grant | null {
    const row = this.db
      .query<{ family: string; client_id: string; data: Uint8Array; used: number }, [Buffer, string, number]>(
        "SELECT family, client_id, data, used FROM grants WHERE hash = ? AND kind = ? AND expires_at > ?",
      )
      .get(digest("id", token), kind, now());
    if (!row) return null;
    const blob = Buffer.from(row.data);
    const decipher = createDecipheriv("aes-256-gcm", digest("key", token), blob.subarray(0, 12));
    decipher.setAuthTag(blob.subarray(12, 28));
    const json = Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString("utf8");
    return { kind, family: row.family, clientId: row.client_id, used: !!row.used, data: JSON.parse(json) };
  }

  markUsed(token: string) {
    this.db.query("UPDATE grants SET used = 1 WHERE hash = ?").run(digest("id", token));
  }

  revokeFamily(family: string) {
    this.db.query("DELETE FROM grants WHERE family = ?").run(family);
  }

  close() {
    this.db.close();
  }
}
