FROM python:3.11-slim

COPY --from=ghcr.io/astral-sh/uv:0.13.5 /uv /usr/local/bin/uv

WORKDIR /app
ENV UV_LINK_MODE=copy
ENV UV_NO_CACHE=1
ENV UV_PYTHON_DOWNLOADS=never
ENV PATH="/app/.venv/bin:$PATH"
ENV STREAMLIT_SERVER_HEADLESS=true
ENV STREAMLIT_BROWSER_GATHER_USAGE_STATS=false

COPY pyproject.toml uv.lock README.pypi.md LICENSE ./
COPY src ./src
COPY dashboard ./dashboard
COPY experiments/005_temporal_transformer_trust ./experiments/005_temporal_transformer_trust

RUN uv sync --locked --no-build --extra dashboard \
    && useradd --create-home --uid 10001 tsi

USER tsi

EXPOSE 8501
ENTRYPOINT ["streamlit", "run", "dashboard/app.py", "--server.address=0.0.0.0", "--server.port=8501"]
