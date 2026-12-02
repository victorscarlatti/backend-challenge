FROM oven/bun:1.2.18-alpine AS build

WORKDIR /app
COPY package.json ./
RUN bun install
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN bun run build

FROM oven/bun:1.2.18-alpine AS runtime

WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/bun.lock ./bun.lock
RUN bun install --production --frozen-lockfile
COPY --from=build /app/dist ./dist

EXPOSE 3000
CMD ["bun", "run", "start:prod"]
