FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
COPY apps/signaling/package.json apps/signaling/package.json
COPY packages/auth/package.json packages/auth/package.json
COPY packages/protocol/package.json packages/protocol/package.json
RUN npm ci
COPY . .
RUN npm run build

EXPOSE 3000 3001
CMD ["npm", "run", "start", "-w", "@imageshare/web"]
