# syntax=docker/dockerfile:1

FROM node:26-trixie-slim AS base
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core fonts-noto-cjk \
  && rm -rf /var/lib/apt/lists/*
# drawtext uses one font and has no fallback. Debian's default, DejaVu Sans, has no Chinese,
# Japanese or Korean characters.
COPY <<EOF /etc/fonts/local.conf
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <alias binding="same">
    <family>sans-serif</family>
    <prefer><family>Noto Sans CJK TC</family></prefer>
  </alias>
</fontconfig>
EOF
WORKDIR /app

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# Runs the whole test suite against the exact FFmpeg that ships in the image:
#   docker build --target test .
FROM build AS test
COPY test ./test
ENV REQUIRE_FULL_FFMPEG=1
RUN npm run typecheck && npm test

FROM base AS dependencies
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM base AS runtime
ENV NODE_ENV=production \
  HOME=/tmp \
  FFMPEG_MCP_TRANSPORT=http \
  FFMPEG_MCP_HOST=0.0.0.0 \
  FFMPEG_MCP_PORT=3000 \
  FFMPEG_MCP_ALLOWED_DIRS=/media
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json LICENSE ./
RUN install -d -o node -g node /media
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD \
  ["node", "-e", "fetch(`http://127.0.0.1:${process.env.FFMPEG_MCP_PORT}/readyz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["node", "/app/dist/index.js"]
