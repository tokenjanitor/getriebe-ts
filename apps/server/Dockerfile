FROM docker.io/library/node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS build
WORKDIR /workspace
RUN npm install --global pnpm@12.23.0
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter '@getriebe/server...' build

# Preserve the workspace layout for pnpm's production dependency links.
RUN mkdir /runtime \
    && cp package.json pnpm-lock.yaml pnpm-workspace.yaml /runtime/ \
    && pnpm --filter '@getriebe/server...' exec sh -ec \
        'destination="/runtime/${PWD#/workspace/}"; mkdir -p "$destination"; cp -R package.json dist "$destination/"' \
    && cp -R apps/server/examples /runtime/apps/server/examples \
    && cd /runtime \
    && pnpm install --prod --frozen-lockfile

FROM docker.io/library/node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9
ENV NODE_ENV=production GETRIEBE_SQLITE_PATH=/data/getriebe.sqlite
WORKDIR /app
COPY --from=build /runtime/ /app/
RUN mkdir /data && chown node:node /data
USER node
CMD ["node", "apps/server/dist/cli.js"]
