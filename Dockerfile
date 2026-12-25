# Build stage runs on the build host's platform: its output (JS + static
# files) is platform-independent.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig*.json vite.config.ts ./
COPY src ./src
RUN npm run build

# Runtime stage installs production deps for the target platform, so native
# packages (@node-rs/argon2) get the right prebuilt binary.
FROM node:24-alpine
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist ./dist
# Sync jobs, two-way sync state and run history live here (mount a volume).
RUN mkdir -p /data && chown node:node /data
VOLUME /data
# Which commit (and tag) this image is, for the version line in the menu.
ARG PF_COMMIT=""
ARG PF_VERSION=""
ENV PF_COMMIT=$PF_COMMIT PF_VERSION=$PF_VERSION
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1
CMD ["node", "dist/server/index.js"]
