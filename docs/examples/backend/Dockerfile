FROM docker.io/library/node:24-bookworm-slim
WORKDIR /app
COPY --chown=node:node package.json server.mjs ts-grm-migrate.config.mjs model.mjs review.json.verified.json ./
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node node_modules ./node_modules
USER node
CMD ["node","server.mjs"]
