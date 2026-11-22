FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
# Install dependencies first so this layer is cached when only source changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
USER node
EXPOSE 4002
CMD ["node", "src/index.js"]
