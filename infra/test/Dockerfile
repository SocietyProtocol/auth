# Everything the tests need, on Linux like production. Used by infra/verify.sh.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl && rm -rf /var/lib/apt/lists/*
RUN corepack enable
ENV CI=true
WORKDIR /app
# The slow steps first, each with only the files it depends on, so that most changes repeat none of them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .node-version ./
RUN pnpm install --frozen-lockfile
RUN pnpm exec playwright install --with-deps --only-shell chromium
COPY . .
