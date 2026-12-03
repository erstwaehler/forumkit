FROM rust:1.100-bookworm AS build
WORKDIR /workspace
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates/ ./crates/
COPY services/ ./services/
COPY proto/ ./proto/
RUN cargo build --release --locked -p forumkit-core

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /tmp
COPY --from=build --chown=10001:10001 /workspace/target/release/forumkit-core /usr/local/bin/forumkit-core
USER 10001:10001
EXPOSE 50051 7070
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 CMD ["forumkit-core", "healthcheck"]
ENTRYPOINT ["forumkit-core"]
