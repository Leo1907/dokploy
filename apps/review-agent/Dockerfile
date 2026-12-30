FROM node:26-alpine

WORKDIR /app
COPY src ./src
COPY package.json ./

ENV NODE_ENV=production \
    AGENT_PORT=8080

USER node
EXPOSE 8080

CMD ["node", "src/server.ts"]
