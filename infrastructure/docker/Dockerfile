FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS toolchain
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 CHECKPOINT_DISABLE=1

FROM toolchain AS manifests
RUN npm install --prefix /opt/toolchain --ignore-scripts pnpm@12.21.0
ENV PATH=/opt/toolchain/node_modules/.bin:$PATH
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY services/api/package.json services/api/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/financial-domain/package.json packages/financial-domain/package.json

FROM manifests AS build
RUN pnpm install --frozen-lockfile --prod=false
COPY packages/contracts/src ./packages/contracts/src
COPY packages/financial-domain/src ./packages/financial-domain/src
COPY tsconfig.base.json ./
COPY apps/web/tsconfig.json apps/web/next.config.mjs apps/web/postcss.config.mjs apps/web/proxy.ts ./apps/web/
COPY apps/web/app ./apps/web/app
COPY services/api/tsconfig.json ./services/api/
COPY services/api/src ./services/api/src
COPY services/api/prisma.config.ts ./services/api/
COPY services/api/prisma ./services/api/prisma
RUN pnpm -r build

# The API's private file store. It is empty in the image and owned by the runtime user, so a new volume inherits that.
RUN mkdir -p /out/sources

FROM manifests AS api-dependencies
RUN pnpm --filter @profitguard/api... install --prod --frozen-lockfile

FROM manifests AS migration-dependencies
RUN apt-get update && apt-get install -y --no-install-recommends libssl3=3.0.22-1~deb12u2
RUN pnpm --filter @profitguard/api... install --prod=false --frozen-lockfile

FROM manifests AS web-dependencies
RUN pnpm --filter @profitguard/web install --prod --frozen-lockfile

FROM gcr.io/distroless/cc-debian13:nonroot@sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2 AS runtime
COPY --from=toolchain /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 CHECKPOINT_DISABLE=1
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/node"]

FROM runtime AS migrate
COPY --from=migration-dependencies /app/node_modules ./node_modules
COPY --from=migration-dependencies /app/services/api/node_modules ./services/api/node_modules
COPY services/api/prisma ./services/api/prisma
COPY services/api/package.json services/api/prisma.config.ts ./services/api/
WORKDIR /app/services/api
CMD ["node_modules/prisma/build/index.js", "migrate", "deploy"]

FROM runtime AS api
HEALTHCHECK --interval=30s --timeout=4s --start-period=5s CMD ["/usr/local/bin/node", "-e", "fetch('http://127.0.0.1:3001/api/v1/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
COPY --from=api-dependencies /app/node_modules ./node_modules
COPY --from=api-dependencies /app/packages/contracts ./packages/contracts
COPY --from=build /app/packages/contracts/src ./packages/contracts/src
COPY --from=api-dependencies /app/packages/financial-domain ./packages/financial-domain
COPY --from=build /app/packages/financial-domain/src ./packages/financial-domain/src
COPY --from=api-dependencies /app/services/api/node_modules ./services/api/node_modules
COPY --from=build /app/services/api/package.json ./services/api/package.json
COPY --from=build /app/services/api/dist ./services/api/dist
COPY --from=build --chown=65532:65532 --chmod=700 /out/sources /var/lib/profitguard/sources
ENV HOST=0.0.0.0
CMD ["services/api/dist/main.js"]

FROM runtime AS web
HEALTHCHECK --interval=30s --timeout=4s --start-period=5s CMD ["/usr/local/bin/node", "-e", "fetch('http://127.0.0.1:3000/').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
COPY --from=web-dependencies /app/node_modules ./node_modules
COPY --from=web-dependencies /app/apps/web/node_modules ./apps/web/node_modules
COPY --from=build /app/apps/web/.next ./apps/web/.next
COPY --from=build /app/apps/web/next.config.mjs ./apps/web/next.config.mjs
CMD ["apps/web/node_modules/next/dist/bin/next", "start", "apps/web", "--hostname", "0.0.0.0", "--port", "3000"]

FROM nginx:1.30.8-alpine@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3 AS ingress
# Security fixes as minimum versions; see services/intelligence/Dockerfile.
RUN apk add --no-cache --upgrade 'busybox>=1.37.0-r32' 'busybox-binsh>=1.37.0-r32' 'ssl_client>=1.37.0-r32' \
    'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0' 'libxml2>=2.13.9-r5'
COPY infrastructure/docker/nginx.conf /etc/nginx/nginx.conf
USER nginx
ENTRYPOINT ["nginx"]
CMD ["-g", "daemon off;"]
HEALTHCHECK --interval=30s --timeout=4s --start-period=5s CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:3001/api/v1/health"]
