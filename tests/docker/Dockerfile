# Test sandbox: Pi 1.2.0 installed exactly as the Harness Leaderboard installs it (its lockfile, npm ci).
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 procps curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY lock/package.json lock/package-lock.json /opt/pi/
RUN cd /opt/pi && npm ci --ignore-scripts --no-audit --no-fund && ln -s /opt/pi/node_modules/.bin/pi /usr/local/bin/pi && pi --version
WORKDIR /app
