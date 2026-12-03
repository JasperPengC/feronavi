# Preserve the official Valkey runtime and entrypoint; update its Alpine OS packages.
FROM valkey/valkey:8-alpine@sha256:9971099af41c36e887aabdfe22b80c0fe45df949163dfc9cb434febc57cfc3fc
RUN apk upgrade --no-cache
LABEL org.opencontainers.image.title="Feronavi Valkey cache" \
      org.opencontainers.image.description="Official Valkey 8 with Alpine security updates"
