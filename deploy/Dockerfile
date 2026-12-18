FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY packages/world/package.json packages/world/package.json
COPY apps/halden-desk/package.json apps/halden-desk/package.json
COPY apps/larkspur-desk/package.json apps/larkspur-desk/package.json
RUN npm ci --no-audit --no-fund
COPY . .
RUN useradd --create-home --uid 10001 harness && mkdir -p state captures versions ledger deliveries conversations && chown -R harness /app
USER harness
EXPOSE 8130
CMD ["npx", "tsx", "src/main.ts"]
