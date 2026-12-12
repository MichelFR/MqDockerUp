# Build stage: compiles TypeScript to dist/ with the dev dependencies, which
# never reach the final image.
FROM node:26-alpine AS build

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Production dependencies only. No compiler toolchain is needed: SQLite comes
# from Node's built-in node:sqlite, and the only remaining native addon
# (cpu-features, an optional dependency of ssh2) is skipped when it cannot be
# built.
FROM node:26-alpine AS deps

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Runtime image
FROM node:26-alpine

# 'tini' runs as PID 1: it forwards signals to node and reaps zombies
RUN apk add --no-cache tini

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
# package.json is read at runtime for the version; config.yaml holds the defaults
COPY package*.json config.yaml LICENSE.MD ./
COPY --from=build /app/dist ./dist

# Run node directly (not through npm) so it receives SIGTERM from tini.
# dist/self-update.js is started by the self-update helper with Entrypoint ["node"].
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--enable-source-maps", "dist/index.js"]
