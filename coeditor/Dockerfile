# syntax=docker/dockerfile:1
# cerea-coeditor: the assistant's participant in an open Euro-Office document (ADR 0135).
# The official Playwright image brings Chromium and its libraries; the service is a few hundred
# lines of Node on top of it. Build from this directory:  docker build -t cerea-coeditor coeditor/
FROM mcr.microsoft.com/playwright:v1.65.0-noble
ARG VERSION=0.1.0
LABEL org.opencontainers.image.title="cerea-coeditor" \
      org.opencontainers.image.description="Cerea co-editor: the assistant as a participant in an open Office document" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}"
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
ENV NODE_ENV=production COEDITOR_PORT=8791
USER pwuser
EXPOSE 8791
HEALTHCHECK --interval=15s --timeout=5s --retries=5 --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.COEDITOR_PORT||8791)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/main.mjs"]
