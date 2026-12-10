FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN NODE_ENV=development npm ci -w apps/web
COPY apps/web apps/web
# /api/* is proxied to the API; the target is baked into the Next routes manifest at build time
ARG API_URL=http://api:4000
ENV API_URL=$API_URL NEXT_TELEMETRY_DISABLED=1
RUN npm run build -w apps/web
USER node
EXPOSE 3000
CMD ["npm", "run", "start", "-w", "apps/web"]
