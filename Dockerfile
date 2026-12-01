FROM oven/bun:1.4.4

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile --production --ignore-scripts

COPY src ./src

ENV NODE_ENV=production CONFIG_DIR=/app/config

CMD ["bun", "src/index.ts"]
