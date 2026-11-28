FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json vite.config.ts ./
COPY packages ./packages
RUN npm run build

FROM node:22-bookworm-slim
WORKDIR /app
LABEL org.opencontainers.image.source="https://github.com/itsTasos/Consensus"
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY bin ./bin
USER node
EXPOSE 7319
CMD ["node", "bin/consensus.cjs", "serve"]
