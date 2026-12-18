FROM node:24-bookworm AS ui
WORKDIR /ui
RUN curl -fsSL --retry 3 https://codeload.github.com/KLGomez/CodeScribeAI-front/tar.gz/a673be680b1aac6771a8635d5a1b29032c2374e4 | tar xz --strip-components=1
RUN npm ci --no-audit && VITE_API_URL=/api VITE_GITHUB_OAUTH_URL=/demo npm run build

FROM node:24-bookworm AS api
WORKDIR /app
COPY package*.json ./
RUN npm ci --no-audit
COPY . .
RUN sed -i "s/app.listen(port ?? 3001)/app.listen(port ?? 3001, '127.0.0.1')/" src/main.ts && npm run build && npm prune --omit=dev --no-audit

FROM mongo:7-jammy AS db
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends util-linux redis-server nginx ca-certificates libcurl4 && rm -f /etc/nginx/sites-enabled/default
COPY --from=db /usr/bin/mongod /usr/bin/mongod
RUN mongod --version
WORKDIR /app
COPY --from=api /app/dist dist
COPY --from=api /app/node_modules node_modules
COPY --from=ui /ui/dist /var/www/html
COPY --from=ui /ui/nginx-security-headers.conf /etc/nginx/security-headers.conf
COPY staging/site.conf /etc/nginx/conf.d/staging.conf
COPY staging/start.sh .
RUN sed -i 's/worker_processes auto/worker_processes 1/' /etc/nginx/nginx.conf && nginx -t && bash -n start.sh
ENV NODE_ENV=production DEMO_ENABLED=true NOTION_ENABLED=false
EXPOSE 10000
CMD ["bash", "start.sh"]
