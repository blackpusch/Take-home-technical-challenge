# Build estático del panel servido por nginx, que reenvía /api y /socket.io al backend.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY apps/web apps/web
ARG VITE_ADMIN_API_KEY=dev-admin-key-change-me
ENV VITE_ADMIN_API_KEY=$VITE_ADMIN_API_KEY
RUN npm run build -w apps/web

FROM nginx:1.27-alpine
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
