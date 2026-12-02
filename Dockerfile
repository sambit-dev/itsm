# One image for every ITSM service; each Deployment picks its module via SERVICE.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# Optional extra root CAs (e.g. a corporate TLS-inspection proxy). Any certs/*.crt is trusted.
COPY certs/ /usr/local/share/ca-certificates/extra/
RUN update-ca-certificates
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    PIP_CERT=/etc/ssl/certs/ca-certificates.crt

WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY itsm ./itsm

RUN useradd -u 10001 -m app
USER 10001

ENV SERVICE=portal
EXPOSE 8000
CMD ["sh", "-c", "exec uvicorn itsm.${SERVICE}.main:app --host 0.0.0.0 --port 8000 --proxy-headers --no-access-log"]
