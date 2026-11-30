# Imagen del backend. El contexto de build es la raíz del monorepo.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY apps/api apps/api
WORKDIR /app/apps/api
RUN npm run build
EXPOSE 3000
CMD ["node", "dist/server.js"]
