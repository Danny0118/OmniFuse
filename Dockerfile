# syntax=docker/dockerfile:1.7
FROM node:22-alpine AS runtime

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4180

WORKDIR /app

# Copy zero-dependency application source and metadata
COPY package.json LICENSE README.md ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts

# Prepare writable runtime directories owned by non-root user
RUN mkdir -p /app/data /app/agent_workspace /app/outputs \
    && chown -R node:node /app

USER node

EXPOSE 4180

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4180) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.mjs"]
