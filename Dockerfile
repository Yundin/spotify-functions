# multi-stage build (node:25-slim: no native modules in this service)
FROM node:25-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY . .
# fail the image build on type errors
RUN npx tsc --noEmit

FROM node:25-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
# example config so a bare `docker run` works; the stack compose mounts
# config.yaml over /app/config.yaml (CONFIG_PATH)
COPY config.example.yaml ./config.example.yaml
CMD ["./node_modules/.bin/tsx", "src/index.ts"]
