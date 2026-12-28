export type JsonSchema = Record<string, any>;

export interface Operation {
  name: string;
  method: string;
  path: string;
  tag: string;
  title: string;
  description: string;
  auth: "user" | "admin" | "none";
  body: "json" | "multipart" | "none";
  pathParams: string[];
  queryParams: string[];
  inputSchema: JsonSchema & { type: "object" };
  readOnly: boolean;
  destructive: boolean;
}

const METHODS = ["get", "post", "put", "patch", "delete"];

/** POSTs que apenas consultam dados. */
const READ_ONLY_POSTS = new Set([
  "/user/info",
  "/user/check",
  "/user/avatar",
  "/user/business-profile",
  "/group/inviteinfo",
  "/chat/downloadimage",
  "/chat/downloadsticker",
  "/chat/downloadvideo",
  "/chat/downloaddocument",
  "/chat/downloadaudio",
]);

/** GETs com efeito colateral: reset do link de convite e pedido de histórico ao celular. */
const WRITING_GETS = new Set(["/group/invitelink", "/session/history"]);

/** Operações que apagam, revogam ou desconectam algo (além de todo DELETE). */
const DESTRUCTIVE = new Set([
  "/session/disconnect",
  "/session/logout",
  "/chat/delete",
  "/chat/send/edit",
  "/group/leave",
  "/group/invitelink",
  "/group/photo/remove",
  "/group/updateparticipants",
  "/newsletter/leave",
  "/labels/edit",
  "/admin/users/{id}/proxy-pool/release",
]);

/** Correções para trechos em que a spec é omissa ou se contradiz. */
const BODY_PATCHES: Record<string, JsonSchema> = {
  "post /user/privacy": {
    type: "object",
    required: ["Name", "Value"],
    properties: {
      Name: {
        type: "string",
        enum: ["groupadd", "last", "status", "profile", "readreceipts", "online", "calladd"],
      },
      Value: {
        type: "string",
        enum: ["all", "contacts", "contact_blacklist", "none", "match_last_seen", "known"],
      },
    },
  },
};
// A spec exige "Chat", mas a propriedade declarada é "ChatPhone".
const REQUIRED_PATCHES: Record<string, string[]> = {
  "post /chat/markread": ["Id", "ChatPhone"],
};

const TYPE_ALIASES: Record<string, string> = { bool: "boolean", float: "number" };

/** Converte os esquemas (mistura de Swagger 2 e OpenAPI 3) em JSON Schema válido, sem $ref. */
export function normalizeSchema(input: JsonSchema, root: JsonSchema, seen: string[] = []): JsonSchema {
  if (typeof input.$ref === "string") {
    const ref = input.$ref;
    if (seen.includes(ref)) return { type: "object" };
    const target = ref.replace(/^#\//, "").split("/").reduce<any>((o, key) => o?.[key], root);
    if (!target) throw new Error(`$ref não encontrada na spec: ${ref}`);
    return normalizeSchema(target, root, [...seen, ref]);
  }

  const out: JsonSchema = {};
  for (const key of [
    "description", "enum", "default", "pattern", "minimum", "maximum", "minLength", "maxLength",
    "minItems", "maxItems", "uniqueItems", "minProperties", "additionalProperties",
  ]) {
    if (input[key] !== undefined) out[key] = input[key];
  }
  if (input.example !== undefined && input.example !== null) out.examples = [input.example];

  let properties: Record<string, JsonSchema> | undefined;
  if (input.properties) {
    properties = {};
    for (const [name, value] of Object.entries<JsonSchema>(input.properties)) {
      properties[name] = normalizeSchema(value, root, seen);
    }
  }

  // Vários campos são listas declaradas como "object" ou "string"; o exemplo revela o tipo real.
  if (Array.isArray(input.example) && input.type !== "array") {
    const first = input.example[0];
    if (first && typeof first === "object") {
      const itemProps: Record<string, JsonSchema> = {};
      for (const item of input.example) {
        for (const [k, v] of Object.entries(item)) itemProps[k] = { type: typeof v };
      }
      out.items = { type: "object", properties: { ...itemProps, ...properties } };
    } else {
      out.items = { type: "string" };
    }
    out.type = "array";
    return out;
  }

  if (typeof input.type === "string") {
    if (input.type.includes("|")) {
      out.type = "string";
      out.enum = input.type.split("|");
    } else {
      out.type = TYPE_ALIASES[input.type] ?? input.type;
    }
    if (input.nullable) out.type = [out.type, "null"];
  }
  if (input.items) out.items = normalizeSchema(input.items, root, seen);
  if (properties) {
    out.type ??= "object";
    out.properties = properties;
    if (Array.isArray(input.required)) {
      const required = input.required.filter((name: string) => name in properties);
      if (required.length) out.required = required;
    }
  }
  return out;
}

const cleanText = (text = "") =>
  text.replace(/<br\s*\/?>/gi, "\n").replace(/<\/?[a-z][^>]*>/gi, "").replace(/\n{2,}/g, "\n").trim();

export function parseOperations(spec: any): Operation[] {
  const operations: Operation[] = [];
  for (const [path, item] of Object.entries<any>(spec.paths)) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      const id = `${method} ${path}`;

      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      const add = (name: string, schema: JsonSchema) => {
        if (name in properties) throw new Error(`Parâmetro duplicado em ${id}: ${name}`);
        properties[name] = schema;
      };

      const pathParams: string[] = [];
      const queryParams: string[] = [];
      for (const p of [...(item.parameters ?? []), ...(op.parameters ?? [])]) {
        if (p.in !== "path" && p.in !== "query") continue;
        (p.in === "path" ? pathParams : queryParams).push(p.name);
        const schema = normalizeSchema(p.schema ?? { type: p.type ?? "string" }, spec);
        add(p.name, p.description ? { ...schema, description: p.description } : schema);
        if (p.required || p.in === "path") required.push(p.name);
      }

      const content = op.requestBody?.content;
      const body = !content ? "none" : content["multipart/form-data"] ? "multipart" : "json";
      let minProperties: number | undefined;
      if (content) {
        const raw = content["multipart/form-data"]?.schema ?? content["application/json"]?.schema;
        const schema = normalizeSchema(BODY_PATCHES[id] ?? raw ?? { type: "object" }, spec);
        for (const [name, value] of Object.entries<JsonSchema>(schema.properties ?? {})) add(name, value);
        required.push(...(REQUIRED_PATCHES[id] ?? schema.required ?? []));
        minProperties = schema.minProperties;
      }
      if (body === "multipart" && properties.Audio) {
        properties.Audio.description = "Gravação em base64 ou data URL (data:audio/...;base64,...)";
      }

      const usesAdmin = op.security?.some((s: object) => "AdminAuth" in s);
      const summary = cleanText(op.summary) || id;
      const details = cleanText(op.description);
      operations.push({
        name: `${method}_${path.replace(/[{}]/g, "").replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "")}`,
        method: method.toUpperCase(),
        path,
        tag: String(op.tags?.[0] ?? "Other").trim(),
        title: summary,
        description: details && details !== summary ? `${summary}\n\n${details}` : summary,
        auth: usesAdmin ? "admin" : op.security ? "user" : "none",
        body,
        pathParams,
        queryParams,
        inputSchema: {
          type: "object",
          properties,
          ...(required.length && { required }),
          ...(minProperties && { minProperties }),
          ...(body === "none" && { additionalProperties: false }),
        },
        readOnly: method === "get" ? !WRITING_GETS.has(path) : READ_ONLY_POSTS.has(path),
        destructive: method === "delete" || DESTRUCTIVE.has(path),
      });
    }
  }
  if (new Set(operations.map((o) => o.name)).size !== operations.length) {
    throw new Error("A spec gera nomes de ferramenta duplicados");
  }
  return operations;
}

export async function loadOperations(specPath: string, tags?: string[]): Promise<Operation[]> {
  const all = parseOperations(Bun.YAML.parse(await Bun.file(specPath).text()));
  if (!tags) return all;
  const known = new Set(all.map((o) => o.tag.toLowerCase()));
  const wanted = new Set(tags.map((t) => t.toLowerCase()));
  for (const tag of wanted) {
    if (!known.has(tag)) throw new Error(`Tag desconhecida em WUZAPI_TAGS: ${tag} (disponíveis: ${[...known].join(", ")})`);
  }
  return all.filter((o) => wanted.has(o.tag.toLowerCase()));
}
