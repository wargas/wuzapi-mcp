const STYLE = `
:root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}
body{max-width:26rem;margin:10vh auto;padding:0 1.25rem}
h1{font-size:1.4rem}label{display:block;margin:1rem 0 .25rem;font-weight:600}
input{width:100%;box-sizing:border-box;padding:.6rem;font:inherit;border:1px solid #8888;border-radius:.4rem}
button{margin-top:1.5rem;width:100%;padding:.7rem;font:inherit;font-weight:600;border:0;border-radius:.4rem;background:#0b7a4b;color:#fff;cursor:pointer}
small{opacity:.8}code{overflow-wrap:anywhere}.error{padding:.6rem .8rem;border-radius:.4rem;background:#b3261e;color:#fff}`;

const styleHash = new Bun.CryptoHasher("sha256").update(STYLE).digest("base64");

export function htmlPage(title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${Bun.escapeHTML(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        // Sem form-action: o Chrome o aplica também ao redirecionamento de volta ao cliente.
        "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${styleHash}'; frame-ancestors 'none'; base-uri 'none'`,
      },
    },
  );
}

export const errorPage = (message: string, status = 400) =>
  htmlPage("Erro", `<h1>Não foi possível autorizar</h1><p>${Bun.escapeHTML(message)}</p>`, status);

export function loginPage(opts: {
  clientName: string;
  redirectUri: string;
  hidden: Record<string, string>;
  error?: string;
  status?: number;
}): Response {
  const hidden = Object.entries(opts.hidden)
    .map(([k, v]) => `<input type="hidden" name="${Bun.escapeHTML(k)}" value="${Bun.escapeHTML(v)}">`)
    .join("");
  const url = new URL(opts.redirectUri);
  const destination = /^https?:$/.test(url.protocol) ? url.origin : `${url.protocol}//${url.host}`;
  return htmlPage(
    "Conectar ao WuzAPI",
    `<h1>Conectar ao WuzAPI</h1>
<p><strong>${Bun.escapeHTML(opts.clientName)}</strong> quer acessar seu WhatsApp pelo WuzAPI. Após autorizar, você voltará para <code>${Bun.escapeHTML(destination)}</code>.</p>
<p><small>O nome acima foi informado pelo próprio aplicativo. Continue só se você iniciou esta conexão.</small></p>
${opts.error ? `<p class="error" role="alert">${Bun.escapeHTML(opts.error)}</p>` : ""}
<form method="post" action="/authorize">${hidden}
<label for="user_token">Token de usuário</label>
<input id="user_token" name="user_token" type="password" autocomplete="off" autofocus>
<label for="admin_token">Token de administrador (opcional)</label>
<input id="admin_token" name="admin_token" type="password" autocomplete="off">
<small>Preencha só se quiser liberar as ferramentas de administração.</small>
<button type="submit">Autorizar</button></form>`,
    opts.status,
  );
}
