FROM node:22.23.4-alpine

WORKDIR /app
RUN chown node:node /app
USER node

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY index.html postcss.config.js tsconfig.json tsconfig.node.json vite.config.ts ./
COPY src ./src

EXPOSE 5175

CMD ["npm", "run", "dev"]
