FROM node:24.23.0-bookworm-slim AS dependencies
WORKDIR /app
RUN npm install --global pnpm@10.33.2
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/pulse-core/package.json packages/pulse-core/package.json
COPY packages/chaos-engine/package.json packages/chaos-engine/package.json
RUN pnpm install --frozen-lockfile
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1

FROM dependencies AS api
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4000
EXPOSE 4000
USER node
CMD ["pnpm", "start"]

FROM dependencies AS web
ARG API_ORIGIN=http://api:4000
ENV API_ORIGIN=${API_ORIGIN}
RUN pnpm build
ENV NODE_ENV=production
EXPOSE 3000
USER node
CMD ["pnpm", "--filter", "@webpulse/web", "start", "--hostname", "0.0.0.0"]
