# Temporary database runner for the self-hosted CosmoBase bootstrap.
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json server.js ./
RUN npm install --no-audit --no-fund
ENV PORT=8080
CMD ["node", "server.js"]
