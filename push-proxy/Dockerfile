# syntax=docker/dockerfile:1.7
ARG BUILDER_IMAGE=cgr.dev/chainguard/go:latest-dev
ARG BASE_IMAGE=cgr.dev/chainguard/static:latest

# Cross-compile on the build host (CGO is off) instead of emulating the target arch.
FROM --platform=$BUILDPLATFORM ${BUILDER_IMAGE} AS builder
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
ARG TARGETOS=linux
ARG TARGETARCH
# Reported by GET /version. release/images.sh passes both; a plain `docker build` leaves "unknown".
ARG BUILD_VERSION=unknown
ARG BUILD_HASH=unknown
RUN pkg="$(go list -m)/internal/version" && \
    CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w -X $pkg.buildTagCurrent=${BUILD_VERSION} -X $pkg.buildTagLatest=${BUILD_VERSION} -X $pkg.buildHash=${BUILD_HASH}" -o /out/bettermost-push-proxy .

FROM ${BASE_IMAGE}
WORKDIR /push-proxy

COPY --from=builder /out/bettermost-push-proxy /usr/local/bin/bettermost-push-proxy
COPY config/mattermost-push-proxy.sample.json /push-proxy/config/mattermost-push-proxy.sample.json
COPY LICENSE.txt NOTICE.txt /push-proxy/

EXPOSE 8066
USER 65532:65532

ENTRYPOINT ["/usr/local/bin/bettermost-push-proxy"]
CMD ["-config", "/push-proxy/config/mattermost-push-proxy.json"]
