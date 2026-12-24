# 设备 Runner 镜像：在任意 Linux 机器 / 容器里运行，把该环境注册为一台设备。
#   docker build -t web-agent-runner -f apps/runner/Dockerfile .
#   拉不到 Docker Hub 时可换基础镜像：--build-arg NODE_IMAGE=node:22-slim
ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE}

WORKDIR /app
RUN corepack enable

# 容器里通过环境变量拿到网关地址和凭证：
#   docker run -d -e WEBAGENT_RUNNER_TOKEN=dvt_... -v webagent_runner_data:/data web-agent-runner

# 先只拷清单，利用 Docker 层缓存安装依赖。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/engine/package.json apps/engine/
COPY apps/runner/package.json apps/runner/
RUN pnpm install --frozen-lockfile --filter @web-agent/runner...

COPY packages/contracts packages/contracts
COPY apps/engine/src apps/engine/src
COPY apps/runner/src apps/runner/src

# 直接用 node + tsx 启动，运行时不再经过 corepack / pnpm（离线也能起）。
WORKDIR /app/apps/runner
ENV WEBAGENT_RUNNER_SERVER=ws://host.docker.internal:4200/runner
ENV WEBAGENT_RUNNER_DEFAULT_PATH=/data

CMD ["node", "--import", "tsx", "src/index.ts"]
