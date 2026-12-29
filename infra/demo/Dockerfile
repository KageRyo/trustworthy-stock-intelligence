FROM python:3.11-slim

COPY --from=ghcr.io/astral-sh/uv:0.13.5 /uv /usr/local/bin/uv

WORKDIR /app
ENV UV_LINK_MODE=copy
ENV UV_NO_CACHE=1
ENV UV_PYTHON_DOWNLOADS=never
ENV PATH="/app/.venv/bin:$PATH"

COPY pyproject.toml uv.lock README.pypi.md LICENSE ./
COPY src ./src
COPY scripts ./scripts

RUN uv sync --locked --no-build --extra data --extra db \
    && useradd --create-home --uid 10001 tsi

USER tsi

CMD ["python", "-m", "scripts.seed_demo"]
