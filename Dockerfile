FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    SKY_BIND=0.0.0.0 \
    SKY_PORT=8090 \
    SKY_CONFIG=/data/config.json

WORKDIR /app

# Create non-root user and persistent config volume directory
RUN addgroup --system sky && adduser --system --ingroup sky sky \
    && mkdir -p /data && chown -R sky:sky /data /app

COPY --chown=sky:sky airports_data.py astronomy.py config_store.py remote_sky.py telemetry.py server.py config.example.json ./
COPY --chown=sky:sky static ./static

USER sky

# Fail the image build immediately if any runtime module or import is missing
RUN python3 -B -c "import server"

EXPOSE 8090
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8090/healthz', timeout=3)" || exit 1

ENTRYPOINT ["python3", "-B", "/app/server.py"]
