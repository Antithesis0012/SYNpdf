FROM node:22-alpine
# poppler-utils provides pdfinfo, pdftoppm and pdftotext.
# Alpine ships no fonts: without them, text in fonts a PDF does not embed
# (e.g. the standard Helvetica/Times/Courier) renders as blank in thumbnails.
# Liberation fonts are metric-compatible replacements for those.
RUN apk add --no-cache poppler-utils fontconfig font-liberation
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
USER node
# Healthy while the consume loop keeps touching its heartbeat file.
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "const s=require('fs').statSync('/tmp/worker-heartbeat');process.exit(Date.now()-s.mtimeMs<30000?0:1)"
CMD ["node", "src/index.js"]
