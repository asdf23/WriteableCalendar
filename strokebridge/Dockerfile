FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig*.json vite.config.ts ./
COPY src ./src
COPY server ./server
COPY tests ./tests
COPY public ./public
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0 \
    STROKEBRIDGE_REVIEW_PATH=/data/review.json \
    STROKEBRIDGE_REQUIRE_MOUNT=true
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force && mkdir /data && chown node:node /data
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/server ./server
COPY --from=build --chown=node:node /app/src ./src
USER node
EXPOSE 8080
STOPSIGNAL SIGTERM
CMD ["node", "--experimental-strip-types", "server/start.ts"]
