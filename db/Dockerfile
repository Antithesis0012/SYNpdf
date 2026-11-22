# One-off container: applies pending migrations, then exits.
# docker compose starts the services only after it exits successfully.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY migrate-mongo-config.js ./
COPY migrations ./migrations
USER node
CMD ["sh", "-c", "npx --no-install migrate-mongo up && npx --no-install migrate-mongo status"]
