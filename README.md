# wuzapi-mcp

Servidor MCP (Streamable HTTP) para a API do [WuzAPI](https://github.com/asternic/wuzapi), com autenticação OAuth 2.1. As ferramentas são geradas a partir do [spec.yml](spec.yml) na inicialização.

## Uso

```bash
bun install
cp .env.example .env   # ajuste WUZAPI_URL
bun start
```

No Claude Code, o [.mcp.json](.mcp.json) já aponta para `http://localhost:8765/mcp`. Abra `/mcp`, escolha `wuzapi` e autentique. Para usar em outros projetos:

```bash
claude mcp add --transport http --scope user wuzapi http://localhost:8765/mcp
```

Para clientes na nuvem, como o claude.ai, publique o servidor atrás de um proxy com HTTPS e defina `PUBLIC_URL` com essa origem.

## Autenticação

1. O cliente MCP descobre o servidor OAuth, registra-se e abre a tela de login no navegador.
2. Você informa o **token de usuário** do WuzAPI e, se quiser as ferramentas `admin`, também o **token de administrador**. Os dois são validados na API.
3. O cliente recebe um token de acesso (1 hora) e um de renovação (30 dias, trocado a cada uso). Ele nunca vê os tokens do WuzAPI.

Cada conexão usa as credenciais de quem fez login, então várias pessoas podem compartilhar o mesmo servidor. O banco guarda só o hash dos tokens OAuth, e as credenciais do WuzAPI ficam cifradas com uma chave derivada deles.

## Configuração

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `WUZAPI_URL` | `http://localhost:8080` | URL da API do WuzAPI |
| `PUBLIC_URL` | `http://localhost:PORT` | Origem pública deste servidor; exige https fora de localhost |
| `HOST` | `127.0.0.1` | Interface de rede; use `0.0.0.0` em contêiner |
| `PORT` | `8765` | Porta |
| `DATABASE_PATH` | `wuzapi-mcp.sqlite` | Banco do OAuth |
| `WUZAPI_TAGS` | todas | Categorias a expor, separadas por vírgula |

## Desenvolvimento

```bash
bun test
bun check
```
