# syntax=docker/dockerfile:1
# PostgreSQL 16 + pgvector/zhparser; security-patched XML ABI shared with LLVM.
ARG PG_MAJOR=16
ARG ALPINE_VERSION=3.24
ARG POSTGRES_IMAGE=postgres:${PG_MAJOR}-alpine${ALPINE_VERSION}
FROM ${POSTGRES_IMAGE} AS postgres-base

# Install and retain the official signed Alpine APK instead of maintaining a fork.
FROM postgres-base AS xml-package
RUN set -eux; \
    apk add --no-cache 'libxml2>=2.13.9-r5'; \
    mkdir -p /out/apks; \
    xml_version="$(apk info -v | sed -n 's/^libxml2-\([0-9].*\)$/\1/p')"; \
    apk fetch --from repositories --output /out/apks libxml2; \
    test -s "/out/apks/libxml2-$xml_version.apk"; \
    apk verify /out/apks/libxml2-*.apk; \
    sha256sum /usr/lib/libxml2.so.2 > /out/libxml2-from-apk.sha256; \
    sha256sum /out/apks/libxml2-*.apk > /out/libxml2-apk.sha256; \
    printf '%s\n' "$xml_version" > /out/libxml2-version

FROM postgres-base AS extension-toolchain
RUN set -efux; \
    : "${DOCKER_PG_LLVM_DEPS:?PostgreSQL base does not declare PGXS LLVM dependencies}"; \
    apk upgrade --no-cache; \
    apk add --no-cache build-base curl ca-certificates bzip2 $DOCKER_PG_LLVM_DEPS
FROM extension-toolchain AS builder
COPY --from=xml-package /out/apks/ /tmp/xml-apks/
RUN set -eux; \
    apk add --no-cache /tmp/xml-apks/libxml2-*.apk 'libxml2-dev>=2.13.9-r5' 'libxml2-utils>=2.13.9-r5'; \
    rm -rf /tmp/xml-apks
ARG PGVECTOR_VER=0.8.7
ARG PGVECTOR_SHA256=cac0b10c360f05b2d521200105ba3697e773d4cd3731f5a915a7e37ebe0bea85
RUN set -eux; \
    curl -fsSL --retry 5 --retry-delay 2 "https://github.com/pgvector/pgvector/archive/refs/tags/v${PGVECTOR_VER}.tar.gz" -o /tmp/vector.tar.gz; \
    echo "${PGVECTOR_SHA256}  /tmp/vector.tar.gz" | sha256sum -c -; \
    tar xzf /tmp/vector.tar.gz -C /tmp; \
    cd "/tmp/pgvector-${PGVECTOR_VER}"; make -j4 OPTFLAGS=""; make install
ARG SCWS_VER=1.2.3
ARG SCWS_SHA256=60d50ac3dc42cff3c0b16cb1cfee47d8cb8c8baa142a58bc62854477b81f1af5
RUN set -eux; \
    curl -fsSL --retry 5 --retry-delay 2 "https://www.xunsearch.com/scws/down/scws-${SCWS_VER}.tar.bz2" -o /tmp/scws.tar.bz2; \
    echo "${SCWS_SHA256}  /tmp/scws.tar.bz2" | sha256sum -c -; \
    tar xjf /tmp/scws.tar.bz2 -C /tmp; \
    cd "/tmp/scws-${SCWS_VER}"; ./configure --prefix=/usr/local --disable-static; make -j4; make install
ARG ZHPARSER_VER=v2.3
ARG ZHPARSER_SHA256=96fe19f1b72c922eab19ecfc305384381562ff840da4d3b77452e21fefe8f0d2
RUN set -eux; \
    curl -fsSL --retry 5 --retry-delay 2 "https://github.com/amutu/zhparser/archive/refs/tags/${ZHPARSER_VER}.tar.gz" -o /tmp/zhparser.tar.gz; \
    echo "${ZHPARSER_SHA256}  /tmp/zhparser.tar.gz" | sha256sum -c -; \
    tar xzf /tmp/zhparser.tar.gz -C /tmp; \
    cd "/tmp/zhparser-${ZHPARSER_VER#v}"; make -j4; make install

FROM postgres-base AS runtime
COPY --from=xml-package /out/apks/ /tmp/xml-apks/
RUN set -eux; apk upgrade --no-cache; apk add --no-cache 'libcrypto3>=3.5.9-r1' 'libssl3>=3.5.9-r1' /tmp/xml-apks/libxml2-*.apk; rm -rf /tmp/xml-apks
COPY --from=builder /usr/local/lib/postgresql/vector.so /usr/local/lib/postgresql/zhparser.so /usr/local/lib/postgresql/
COPY --from=builder /usr/local/lib/postgresql/bitcode/vector/ /usr/local/lib/postgresql/bitcode/vector/
COPY --from=builder /usr/local/lib/postgresql/bitcode/zhparser/ /usr/local/lib/postgresql/bitcode/zhparser/
COPY --from=builder /usr/local/lib/postgresql/bitcode/vector.index.bc /usr/local/lib/postgresql/bitcode/zhparser.index.bc /usr/local/lib/postgresql/bitcode/
COPY --from=builder /usr/local/share/postgresql/extension/vector* /usr/local/share/postgresql/extension/
COPY --from=builder /usr/local/share/postgresql/extension/zhparser* /usr/local/share/postgresql/extension/
COPY --from=builder /usr/local/lib/libscws.so* /usr/local/lib/
COPY --from=builder /usr/local/share/postgresql/tsearch_data/dict.utf8.xdb /usr/local/share/postgresql/tsearch_data/rules.utf8.ini /usr/local/share/postgresql/tsearch_data/
COPY --from=builder /usr/local/etc/ /usr/local/etc/
COPY --from=builder /usr/local/bin/scws /usr/local/bin/scws-gen-dict /usr/local/bin/
COPY LICENSE /usr/share/doc/feronavi/LICENSE
COPY docker/db/NOTICE.alpine /usr/share/doc/feronavi/NOTICE
COPY docker/db/licenses/ /usr/share/doc/feronavi/licenses/
COPY docker/db/libxml2/alpine-package.json /usr/share/doc/feronavi/security/libxml2-alpine-package.json
COPY --from=xml-package /out/libxml2-from-apk.sha256 /out/libxml2-apk.sha256 /out/libxml2-version /usr/share/doc/feronavi/security/
COPY docker/db/initdb.d/ /docker-entrypoint-initdb.d/
RUN --mount=type=bind,source=docker/db/llvm-library.sh,target=/tmp/feronavi-llvm-library \
    set -eux; \
    test -s /usr/local/lib/postgresql/vector.so; test -s /usr/local/lib/postgresql/zhparser.so; \
    test -s /usr/local/share/postgresql/tsearch_data/dict.utf8.xdb; test -s /usr/local/etc/rules.utf8.ini; \
    test -s /usr/share/doc/feronavi/licenses/pgvector-LICENSE; test -s /usr/share/doc/feronavi/licenses/zhparser-COPYRIGHT; \
    test -s /usr/share/doc/feronavi/licenses/scws-COPYING; test -s /usr/share/doc/feronavi/licenses/libxml2-Copyright; \
    xml_version="$(cat /usr/share/doc/feronavi/security/libxml2-version)"; \
    apk info -e "libxml2=$xml_version"; \
    test "$(apk version -t "$xml_version" 2.13.9-r5)" != '<'; \
    apk info -W /usr/lib/libxml2.so.2; \
    expected_xml_sha="$(cut -d ' ' -f1 /usr/share/doc/feronavi/security/libxml2-from-apk.sha256)"; \
    echo "$expected_xml_sha  /usr/lib/libxml2.so.2" | sha256sum -c -; \
    sha256sum /usr/lib/libxml2.so.2 > /usr/share/doc/feronavi/security/libxml2-binary.sha256; \
    llvm_library="$(sh /tmp/feronavi-llvm-library)"; \
    scanelf -n /usr/local/bin/postgres /usr/local/lib/postgresql/vector.so /usr/local/lib/postgresql/zhparser.so "$llvm_library" /usr/lib/libxslt.so.1; \
    chmod 0644 /docker-entrypoint-initdb.d/*.sql
ENV POSTGRES_INITDB_ARGS="--encoding=UTF8 --locale=C.UTF-8"
