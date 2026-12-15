# syntax=docker/dockerfile:1.7

# --- Stage 1: Build TypeScript bundle ---
FROM node:24-slim AS builder

WORKDIR /build

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src

RUN npm run build && npm prune --omit=dev

# --- Stage 2: Runtime sandbox image ---
FROM node:24-slim AS runtime

# Configurable Wave 1 harness CLI versions
ARG INSTALL_HARNESS_CLIS=true

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      curl \
      file \
      git \
      jq \
      openssh-client \
      patch \
      poppler-utils \
      procps \
      python3 \
      python3-venv \
      python-is-python3 \
      ripgrep \
      sqlite3 \
      tini \
      tree \
      unzip \
      xz-utils \
      zip \
    && rm -rf /var/lib/apt/lists/*

# Fast multi-arch Python package & script runner (`uv` / `uvx`) for non-root workspaces
COPY --from=ghcr.io/astral-sh/uv:0.6.14 /uv /uvx /usr/local/bin/

# Lockfile-pinned codex/opencode CLIs (versions live in clis/package.json)
COPY clis/package.json clis/package-lock.json /opt/harness-clis/
RUN if [ "$INSTALL_HARNESS_CLIS" = "true" ]; then \
      cd /opt/harness-clis \
      && npm ci --omit=dev --no-audit --no-fund \
      && npm cache clean --force; \
    fi
ENV PATH=/opt/harness-clis/node_modules/.bin:$PATH

# Rename default node user (UID/GID 1000) to non-root `runner` (UID/GID 1000)
RUN groupmod --new-name runner node \
    && usermod --login runner --home /home/runner --move-home --shell /bin/bash node \
    && mkdir -p /workspace /opt/bettermost-runner /home/runner/.bettermost-runner \
    && chown -R 1000:1000 /workspace /opt/bettermost-runner /home/runner

COPY --from=builder --chown=1000:1000 /build/package.json /opt/bettermost-runner/package.json
COPY --from=builder --chown=1000:1000 /build/node_modules /opt/bettermost-runner/node_modules
COPY --from=builder --chown=1000:1000 /build/dist /opt/bettermost-runner/dist
COPY --chown=1000:1000 cli-versions.json /opt/bettermost-runner/cli-versions.json
COPY --chown=1000:1000 NOTICE.txt /opt/bettermost-runner/NOTICE.txt

RUN chmod +x /opt/bettermost-runner/dist/index.js \
    && ln -sf /opt/bettermost-runner/dist/index.js /usr/local/bin/bettermost-runner

# Claude Code: the Agent SDK's bundled native binary (always present, independent of INSTALL_HARNESS_CLIS)
RUN ln -sf "$(node -e "console.log(require.resolve('@anthropic-ai/claude-agent-sdk-linux-'+process.arch+'/claude',{paths:['/opt/bettermost-runner']}))")" /usr/local/bin/claude

# Release version that built this image (release/images.sh); the runner reports it to the server.
ARG RUNNER_VERSION=dev
ENV NODE_ENV=production \
    BETTERMOST_RUNNER_VERSION=${RUNNER_VERSION} \
    BETTERMOST_WORKSPACE_ROOT=/workspace \
    HARNESS_STATE_DIR=/home/runner/.bettermost-runner \
    UV_CACHE_DIR=/workspace/.cache/uv

USER 1000:1000
WORKDIR /workspace

ENTRYPOINT ["/usr/bin/tini", "--", "node", "/opt/bettermost-runner/dist/index.js"]
