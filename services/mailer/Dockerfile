FROM rust:1.100-bookworm AS build
WORKDIR /workspace
COPY . .
RUN cargo build --release --locked -p forumkit-mailer

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build --chown=10001:10001 /workspace/target/release/forumkit-mailer /usr/local/bin/forumkit-mailer
USER 10001:10001
EXPOSE 50053
ENTRYPOINT ["forumkit-mailer"]
