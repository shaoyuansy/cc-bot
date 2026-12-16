FROM node:24-bookworm-slim AS web
WORKDIR /opt/web
COPY packages/web-console/package.json packages/web-console/pnpm-lock.yaml packages/web-console/pnpm-workspace.yaml ./
RUN npx --yes pnpm@11.25.0 install --frozen-lockfile
COPY packages/web-console/index.html packages/web-console/tsconfig.json packages/web-console/vite.config.ts ./
COPY packages/web-console/src ./src
RUN npx --yes pnpm@11.25.0 build

FROM node:24-bookworm-slim
RUN mkdir -p /etc/ssl/certs \
    && node -p 'require("node:tls").getCACertificates("bundled").join("\n")' > /etc/ssl/certs/ca-certificates.crt
WORKDIR /opt/cc-bot
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --include=optional \
    && ./node_modules/@anthropic-ai/claude-agent-sdk-linux-$(node -p process.arch)/claude --version
COPY src ./src
COPY --from=web /opt/web/dist ./packages/web-console/dist
COPY packages/web-console/licenses ./packages/web-console/licenses
RUN mkdir -p data && chown node:node data
RUN test -f /usr/share/zoneinfo/Asia/Shanghai && ln -snf /usr/share/zoneinfo/Asia/Shanghai /etc/localtime
ENV CC_BOT_DATA_DIR=/opt/cc-bot/data TZ=Asia/Shanghai
USER node
EXPOSE 8040
CMD ["node", "src/main.ts"]
