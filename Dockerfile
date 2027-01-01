FROM node:24-bookworm-slim AS compile
WORKDIR /app
COPY package*.json tsconfig.json ./
COPY packages/ packages/
COPY services/ services/
RUN npm ci && npm run build && npm prune --omit=dev
FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=compile /app/node_modules ./node_modules
COPY --from=compile /app/build ./build
COPY package.json ./
COPY apps/dashboard/ apps/dashboard/
COPY db/migrations/ db/migrations/
USER node
EXPOSE 3400
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:3400/ready').then(r=>process.exit(r.ok?0:1))"
CMD ["node","build/services/api/main.js"]
