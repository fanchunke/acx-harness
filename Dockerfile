FROM node:24-bookworm-slim AS build

WORKDIR /src
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
RUN pnpm install --frozen-lockfile
RUN pnpm build
RUN mkdir -p /out \
  && pnpm --filter @acx/dsh-agent-http-server pack --pack-destination /out \
  && pnpm --filter @acx/dsh-agent-runtime pack --pack-destination /out \
  && pnpm --filter @acx/dsh-agent-http-app pack --pack-destination /out \
  && mv /out/acx-dsh-agent-http-server-0.1.0.tgz /out/server.tgz \
  && mv /out/acx-dsh-agent-runtime-0.1.0.tgz /out/runtime.tgz \
  && mv /out/acx-dsh-agent-http-app-0.1.0.tgz /out/app.tgz

FROM node:24-bookworm-slim AS runtime

ENV DSH_HOME=/opt/dsh
WORKDIR /opt/acx-runtime

RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
COPY deploy/runtime-package.json ./package.json
COPY deploy/runtime-pnpm-workspace.yaml ./pnpm-workspace.yaml
RUN pnpm install --prod

COPY --from=build /out/server.tgz /opt/acx-packages/server.tgz
COPY --from=build /out/runtime.tgz /opt/acx-packages/runtime.tgz
COPY --from=build /out/app.tgz /opt/acx-packages/app.tgz
RUN pnpm exec dsh plugin --profile acx-agent-http add \
  /opt/acx-packages/runtime.tgz \
  /opt/acx-packages/server.tgz
COPY deploy/profile-pnpm-workspace.yaml /opt/dsh/profiles/acx-agent-http/pnpm-workspace.yaml
RUN pnpm exec dsh plugin --profile acx-agent-http add /opt/acx-packages/app.tgz

WORKDIR /opt/dsh/profiles/acx-agent-http
RUN pnpm pkg set dsh.profile.patchReload=startup

WORKDIR /opt/acx-runtime

COPY deploy/docker-entrypoint.sh /usr/local/bin/acx-agent-http-entrypoint
RUN chmod 0755 /usr/local/bin/acx-agent-http-entrypoint \
  && mkdir -p /var/lib/dsh \
  && chown -R node:node /opt/dsh /opt/acx-runtime /var/lib/dsh

USER node
EXPOSE 8080
ENTRYPOINT ["acx-agent-http-entrypoint"]
CMD ["node", "/opt/acx-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js", "--profile", "acx-agent-http", "--host", "0.0.0.0", "--port", "8080", "--database", "/var/lib/dsh/sessions.db"]
