FROM rust:1.100-bookworm AS build
WORKDIR /workspace
COPY . .
RUN cargo build --release --locked -p forumkit-solver

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build --chown=10001:10001 /workspace/target/release/forumkit-solver /usr/local/bin/forumkit-solver
USER 10001:10001
EXPOSE 50052
ENTRYPOINT ["forumkit-solver"]
