# A pi agent container: pi itself, bash/git/rg for its tools, bash for the
# durable agent's coding tools. Build from the repo root:
#   docker build -t pi-bridge-test -f container/Dockerfile .
FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep \
    && rm -rf /var/lib/apt/lists/*

# pi itself (npm install; Node 22.19+ required, 24 satisfies it)
RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent

# The workspace is volume-mounted at /workspace by the test script; the home
# directory inside the container starts empty, so the container agent sees
# exactly what a fresh machine sees.
WORKDIR /workspace

ENTRYPOINT ["pi"]
