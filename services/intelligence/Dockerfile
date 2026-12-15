FROM node:24.23.0-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS node
FROM python:3.12.16-alpine@sha256:c5ba3deef00c7758561a0f03c26f44f10589263d40e732b8748e0d1f38f6dd89 AS tools
# Security fixes newer than the base image, as minimum versions: Alpine keeps only the latest build of each package,
# so an exact pin breaks the build as soon as a newer fix is published.
RUN apk add --no-cache --upgrade 'libstdc++>=15.2.0-r5' 'busybox>=1.37.0-r32' 'busybox-binsh>=1.37.0-r32' \
    'ssl_client>=1.37.0-r32' 'libcrypto3>=3.5.10-r0' 'libssl3>=3.5.10-r0' 'krb5-libs>=1.22.3-r0'
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN printf '%s\n' 'uv==0.13.12 --hash=sha256:e5f0790f65cd19bd5c3ec442887559f427f230ff079b40f6410c5bdbfe2942ce --hash=sha256:ea089187bcc07ea7556072c008be5d29c527dfa697386dc49afe82a5ea3632b4' | pip install --no-cache-dir --only-binary=:all: --require-hashes -r /dev/stdin
RUN adduser -D -u 10001 worker
ENV UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/home/worker/venv PYTHONDONTWRITEBYTECODE=1
WORKDIR /workspace
USER worker

# The extraction worker. Mock mode only; LangSmith tracing stays off so no run data leaves the machine.
FROM tools AS worker
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev
COPY src ./src
ENV PYTHONPATH=/workspace/src AI_MODE=mock ALLOW_LIVE_AI=false ALLOW_PAID_USAGE=false \
    LANGSMITH_TRACING=false LANGCHAIN_TRACING_V2=false
CMD ["/home/worker/venv/bin/python", "-m", "profitguard.worker"]

FROM tools AS checks
COPY pyproject.toml uv.lock ./
RUN uv sync --locked && uv run --locked pyright --version
COPY --chown=worker:worker src ./src
COPY --chown=worker:worker tests ./tests
RUN chmod 644 src/profitguard/*.py tests/*.py
ENV RUFF_CACHE_DIR=/tmp/ruff PYTHONPATH=/workspace/src
ENV PYTEST_ADDOPTS="-o cache_dir=/tmp/pytest"
CMD ["uv", "run", "--locked", "pytest", "-q"]
