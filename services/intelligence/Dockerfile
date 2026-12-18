# Debian, because ONNX Runtime publishes no build for Alpine.
FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS node
FROM python:3.12.16-slim-trixie@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS tools
# Debian security fixes newer than the pinned base image. The worker image keeps no Node: only the checks need it.
RUN apt-get update && apt-get upgrade --yes --no-install-recommends && rm -rf /var/lib/apt/lists/*
RUN printf '%s\n' 'uv==0.13.12 --hash=sha256:ea089187bcc07ea7556072c008be5d29c527dfa697386dc49afe82a5ea3632b4 --hash=sha256:b474962e22ab0a1ee00921698763df427e944c166e27b0699c7f87db4dc80f7a --hash=sha256:2339b389eb42ab303e0e9fd9990c94a410d9cdbafa0b5a564cdd9773c893a0b6' | pip install --no-cache-dir --only-binary=:all: --require-hashes -r /dev/stdin
RUN useradd --uid 10001 --create-home worker
ENV UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/home/worker/venv PYTHONDONTWRITEBYTECODE=1 \
    ORT_DISABLE_TELEMETRY=1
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
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY pyproject.toml uv.lock ./
RUN uv sync --locked && uv run --locked pyright --version
COPY --chown=worker:worker src ./src
COPY --chown=worker:worker tests ./tests
RUN chmod 644 src/profitguard/*.py tests/*.py
ENV RUFF_CACHE_DIR=/tmp/ruff PYTHONPATH=/workspace/src
ENV PYTEST_ADDOPTS="-o cache_dir=/tmp/pytest"
CMD ["uv", "run", "--locked", "pytest", "-q"]
