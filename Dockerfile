# syntax=docker/dockerfile:1

ARG NODE_VERSION=22-alpine

# 1. Base stage
FROM node:${NODE_VERSION} AS base
WORKDIR /usr/src/app

# 2. Install production dependencies
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# 3. Build TypeScript -> dist/
FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# 4. Production runtime image
FROM base AS final

RUN apk add --no-cache tzdata

ENV NODE_ENV=production
ENV TZ=Asia/Bangkok
ENV PORTAPP=3001

COPY --chown=node:node package.json ./
COPY --from=deps --chown=node:node /usr/src/app/node_modules ./node_modules
COPY --from=build --chown=node:node /usr/src/app/dist ./dist

USER node

EXPOSE 3001

CMD ["node", "dist/server.js"]
