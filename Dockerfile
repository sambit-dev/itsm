# One image for every ITSM service; SERVICE selects which one runs.
# Runs as an unprivileged user, writes nothing to its filesystem (read-only root works),
# and is configured entirely through environment variables:
#   SERVICE        portal | incident | request | change | workflow | knowledge | assistant | support
#   PORT           listen port (default 8000)
#   DATABASE_URL   postgresql://user:password@host:5432/db
#   INTERNAL_TOKEN shared secret between services
#   JWT_SECRET     portal session signing key (portal only)
#   SEED_USERS     JSON list of initial accounts (portal only)
#   *_URL          service addresses (portal and workflow), see charts/itsm or compose.yaml

# ── Front end: React portal built with Vite (static files only, served by the portal) ──
FROM --platform=$BUILDPLATFORM node:22-alpine AS web
# Optional extra root CAs (e.g. a corporate TLS-inspection proxy) for npm.
COPY certs/ /certs/
RUN cat /certs/*.crt > /certs/extra.pem 2>/dev/null || true
ENV NODE_EXTRA_CA_CERTS=/certs/extra.pem
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim

ARG VERSION=0.1.0
LABEL org.opencontainers.image.title="itsm" \
      org.opencontainers.image.description="ITSM service desk: portal, incident, request, change, support, workflow, knowledge and assistant services" \
      org.opencontainers.image.version="${VERSION}"

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# Optional extra root CAs (e.g. a corporate TLS-inspection proxy) used during the build.
COPY certs/ /usr/local/share/ca-certificates/extra/
RUN update-ca-certificates
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    PIP_CERT=/etc/ssl/certs/ca-certificates.crt

WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY itsm ./itsm
COPY --from=web /web/dist ./itsm/portal/static

# Numeric UID so platforms that enforce runAsNonRoot (and OpenShift's random UIDs) accept it.
RUN useradd -u 10001 -m app
USER 10001

ENV SERVICE=portal \
    PORT=8000 \
    APP_VERSION=${VERSION}
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD python -c "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ[\"PORT\"]}/healthz', timeout=2)"
CMD ["sh", "-c", "exec uvicorn itsm.${SERVICE}.main:app --host 0.0.0.0 --port ${PORT} --proxy-headers --forwarded-allow-ips='*' --no-access-log"]
