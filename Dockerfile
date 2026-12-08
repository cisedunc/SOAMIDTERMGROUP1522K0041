# One image definition for every backend service; SERVICE picks which one runs.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY shared ./shared
COPY services ./services
COPY docs/openapi.yaml ./docs/openapi.yaml
ARG SERVICE
ENV SERVICE=${SERVICE}
USER node
CMD ["sh", "-c", "node services/${SERVICE}/src/index.js"]
