# ITSM build and packaging.
#   make image                     build the image locally (itsm:<version>)
#   make push REGISTRY=myacr.azurecr.io   multi-arch build (amd64+arm64) and push
#   make package                   dist/: Helm chart .tgz + image tarball + checksums
#   make kind                      deploy to the local kind cluster with Helm
#   make compose                   run with Docker Compose (no Kubernetes)
#   make test                      end-to-end test against http://localhost:3002

VERSION   ?= $(shell awk '/^appVersion:/ {gsub(/"/, "", $$2); print $$2}' charts/itsm/Chart.yaml)
CHART_VER ?= $(shell awk '/^version:/ {print $$2}' charts/itsm/Chart.yaml)
REGISTRY  ?=
IMAGE     ?= $(if $(REGISTRY),$(REGISTRY)/,)itsm
PLATFORMS ?= linux/amd64,linux/arm64
DIST      := dist

.PHONY: help image push chart image-tar package lint kind compose compose-down test clean

help:
	@grep -E '^#   make' Makefile | sed 's/^#   //'

image:
	docker build --build-arg VERSION=$(VERSION) -t $(IMAGE):$(VERSION) .

push:
	@test -n "$(REGISTRY)" || (echo "Set REGISTRY, e.g. make push REGISTRY=myacr.azurecr.io" && exit 1)
	docker buildx build --platform $(PLATFORMS) --build-arg VERSION=$(VERSION) \
	  -t $(IMAGE):$(VERSION) --push .

lint:
	helm lint charts/itsm
	helm template itsm charts/itsm > /dev/null
	python3 -m py_compile $$(find itsm scripts -name '*.py')
	@find . -name __pycache__ -prune -exec rm -rf {} +

chart: lint
	@mkdir -p $(DIST)
	helm package charts/itsm -d $(DIST)

# Image tarball for registries or clusters without internet access:
#   docker load -i itsm-image-<version>.tar.gz   (or: kind load image-archive ...)
image-tar: image
	@mkdir -p $(DIST)
	docker save $(IMAGE):$(VERSION) | gzip > $(DIST)/itsm-image-$(VERSION).tar.gz

package: chart image-tar
	cd $(DIST) && shasum -a 256 itsm-$(CHART_VER).tgz itsm-image-$(VERSION).tar.gz > SHA256SUMS
	@echo "Packaged:" && ls -lh $(DIST)

kind:
	./scripts/up.sh

compose:
	./scripts/gen-env.sh
	docker compose up -d --build
	@echo "Portal: http://localhost:$${ITSM_PORT:-3002}"

compose-down:
	docker compose down

test:
	python3 scripts/e2e.py

clean:
	rm -rf $(DIST)
