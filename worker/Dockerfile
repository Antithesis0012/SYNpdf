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
EXPOSE 4003
CMD ["node", "src/index.js"]
