# syntax=mirror.gcr.io/docker/dockerfile:1
ARG NODE_IMAGE=mirror.gcr.io/library/node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205
FROM ${NODE_IMAGE} AS base
# Debian security updates for PCRE2, Perl, APT, PAM (CVE-2025-6020), zstd
# (CVE-2026-124851), zlib (CVE-2026-85091, CVE-2026-27171), util-linux
# (CVE-2026-53613, CVE-2026-13595, CVE-2026-27456) and glibc (CVE-2026-136270,
# CVE-2026-115819, CVE-2026-121758) that the pinned Node image predates. The
# versions are exact so an image scan sees what was installed; raise them when
# Debian supersedes one (the build then fails to resolve it) or drop them once
# the Node image pin carries them.
# shadow-utils (CVE-2026-150246): login and passwd 1:4.13.1+dfsg1-0+deb12u1.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libpcre2-8-0=10.42-1+deb12u2 perl-base=5.36.0-7+deb12u4 \
    apt=2.6.2 libapt-pkg6.0=2.6.2 \
    libpam0g=1.5.2-6+deb12u3 libpam-modules=1.5.2-6+deb12u3 libpam-modules-bin=1.5.2-6+deb12u3 \
    libpam-runtime=1.5.2-6+deb12u3 \
    libzstd1=1.5.4+dfsg2-5+deb12u1 zlib1g=1:1.2.13.dfsg-1+deb12u1 \
    bsdutils=1:2.38.1-5+deb12u4 libblkid1=2.38.1-5+deb12u4 libmount1=2.38.1-5+deb12u4 \
    libsmartcols1=2.38.1-5+deb12u4 libuuid1=2.38.1-5+deb12u4 mount=2.38.1-5+deb12u4 \
    util-linux=2.38.1-5+deb12u4 util-linux-extra=2.38.1-5+deb12u4 \
    libc6=2.36-9+deb12u15 libc-bin=2.36-9+deb12u15 \
    login=1:4.13.1+dfsg1-0+deb12u1 passwd=1:4.13.1+dfsg1-0+deb12u1 \
 && rm -rf /var/lib/apt/lists/*

FROM base AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-fund \
 && npm audit --omit=dev --audit-level=moderate

COPY tsconfig.json tsconfig.test.json ./
COPY scripts/copy-assets.mjs ./scripts/copy-assets.mjs
COPY src ./src
# The build embeds its source digest; pass the commit it was built from with
# --build-arg SOURCE_COMMIT=<sha> to embed that too.
ARG SOURCE_COMMIT=""
RUN SOURCE_COMMIT="${SOURCE_COMMIT}" npm run build

RUN npm prune --omit=dev

FROM base AS runtime
WORKDIR /app

LABEL org.opencontainers.image.source="https://github.com/daski-io/provider-full" \
      org.opencontainers.image.description="Daski provider-full runtime"

COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/dist ./dist

# The runtime executes prebuilt JavaScript only. Removing npm/npx eliminates
# an unnecessary package-management attack surface and its transitive tools.
RUN rm -rf /usr/local/lib/node_modules/npm \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx

ENV NODE_ENV=production
EXPOSE 4000
USER node
CMD ["node", "dist/bootstrap.js"]
