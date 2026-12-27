# Build from the directory that holds `packages/` (repository root or unpacked standalone archive):
#   docker build -f packages/ima-service/Dockerfile .
FROM node:22-bookworm-slim

ARG SOURCE_REVISION=local-dev
ARG RELEASE_VERSION=local-dev
LABEL org.opencontainers.image.source="https://github.com/19Chris19/ima-qa-web-agent" \
      org.opencontainers.image.revision=$SOURCE_REVISION \
      org.opencontainers.image.version=$RELEASE_VERSION

ENV NODE_ENV=production IMA_QA_RELEASE_REVISION=$SOURCE_REVISION
WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*
ENV XDG_CONFIG_HOME=/tmp/chromium-config XDG_CACHE_HOME=/tmp/chromium-cache

COPY packages/ima-service/package.json packages/ima-service/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Keep the service's sibling packages one level above /app.
COPY packages/ima-core /ima-core
COPY packages/ima-login /ima-login
COPY packages/ima-dispatch /ima-dispatch
COPY packages/ima-service/public ./public
COPY packages/ima-service/src ./src
COPY packages/ima-service/scripts ./scripts
COPY packages/ima-service/eval/questions.jsonl ./eval/questions.jsonl
COPY packages/ima-service/provider-a-server.js packages/ima-service/module.json ./
COPY packages/ima-service/bin ./bin
COPY packages/ima-service/LICENSE packages/ima-service/source-provenance.json ./

RUN install -d -m 0700 -o node -g node /app/runtime
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "provider-a-server.js"]
