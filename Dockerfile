# The login service: docker build -t outpost-auth:local .
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS base
WORKDIR /app

FROM base AS build
ENV CI=true
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .node-version ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM base
ARG BUILD_ID=unknown
ENV NODE_ENV=production BUILD_ID=$BUILD_ID PORT=14100
USER node
HEALTHCHECK --interval=15s --timeout=4s --start-period=30s CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
COPY --from=build /app/dist ./
CMD ["node", "--enable-source-maps", "main.js"]
