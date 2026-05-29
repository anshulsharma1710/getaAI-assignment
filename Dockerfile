FROM node:20-alpine

WORKDIR /app

COPY package*.json ./

RUN npm ci --omit=dev --no-audit --no-fund

COPY . .

RUN mkdir -p logs

EXPOSE 3000

CMD ["node", "src/index.js"]
