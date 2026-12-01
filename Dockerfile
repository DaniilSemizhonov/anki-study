FROM python:3.13-slim-bookworm
WORKDIR /app
COPY requirements.txt .
RUN apt-get update \
    && apt-get install -y --no-install-recommends tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir -r requirements.txt \
    && useradd --system --uid 10001 --create-home bridge \
    && install -d -o bridge -g bridge -m 0700 /data
COPY bridge.py .
ENV BRIDGE_DATA=/data PYTHONUNBUFFERED=1
USER bridge
EXPOSE 8769
CMD ["python", "bridge.py"]
