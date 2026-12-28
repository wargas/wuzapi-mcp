FROM oven/bun:1.5.0-slim

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts \
  && rm -rf ~/.bun/install/cache

COPY tsconfig.json index.ts spec.yml ./
COPY src ./src

# O banco do OAuth fica em /data: monte um volume para manter os logins entre deploys.
RUN mkdir /data && chown bun:bun /data
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8765 DATABASE_PATH=/data/wuzapi-mcp.sqlite

USER bun
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD bun -e "fetch('http://127.0.0.1:'+process.env.PORT+'/.well-known/oauth-authorization-server').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["bun", "index.ts"]
