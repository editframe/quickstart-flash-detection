FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN npm install --ignore-scripts --no-audit --no-fund --omit=dev --no-save @editframe/api@0.60.34 \
    && npm cache clean --force
COPY endpoint.mjs media.mjs detector.mjs ./
ENV NODE_ENV=production PORT=8080
USER node
EXPOSE 8080
ENTRYPOINT ["node", "/app/endpoint.mjs"]
