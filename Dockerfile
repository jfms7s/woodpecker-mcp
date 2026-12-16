# Keep the build stage on $BUILDPLATFORM: under QEMU its npm ci intermittently crashes.
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# Numeric uid: Kubernetes runAsNonRoot can't resolve `USER node`.
USER 1000:1000
EXPOSE 3000
ENV WOODPECKER_MCP_TRANSPORT=http
CMD ["node", "dist/index.js"]
