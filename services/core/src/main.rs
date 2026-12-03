use std::{
    env, fs, io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use axum::{Router, http::StatusCode, response::IntoResponse, routing::get};
use forumkit_core::CoreServiceImpl;
use forumkit_database::{
    check_connection, close, connect_core_migrator, connect_core_runtime, migrate_core,
};
use forumkit_proto::core::v1::core_service_server::CoreServiceServer;
use prometheus::{Encoder, TextEncoder};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::watch,
    task::JoinHandle,
};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Certificate, Identity, Server, ServerTlsConfig};
use tonic_health::server::health_reporter;
use tracing::info;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if env::args().nth(1).as_deref() == Some("healthcheck") {
        return healthcheck().await;
    }

    let app_env = env::var("APP_ENV")?;
    if !matches!(app_env.as_str(), "development" | "test" | "production") {
        return Err("APP_ENV must be development, test, or production".into());
    }
    forumkit_telemetry::init("forumkit-core")?;

    if env::args().nth(1).as_deref() == Some("migrate") {
        let url = env::var("CORE_MIGRATION_DATABASE_URL")?;
        let pool = connect_core_migrator(&url).await?;
        migrate_core(&pool).await?;
        close(pool).await;
        info!(event = "core.migrations.complete");
        forumkit_telemetry::shutdown();
        return Ok(());
    }

    let database_url = env::var("CORE_DATABASE_URL")?;
    let pool = connect_core_runtime(&database_url).await?;
    check_connection(&pool).await?;
    info!(event = "core.database.connected", pool_max_connections = 4);

    let grpc_addr: SocketAddr = env::var("CORE_GRPC_BIND")
        .unwrap_or_else(|_| "0.0.0.0:50051".to_owned())
        .parse()?;
    let http_addr: SocketAddr = env::var("CORE_HTTP_BIND")
        .unwrap_or_else(|_| "0.0.0.0:7070".to_owned())
        .parse()?;
    let tls = production_tls(&app_env)?;

    let grpc_listener = TcpListener::bind(grpc_addr).await?;
    let grpc_addr = grpc_listener.local_addr()?;
    let http_listener = TcpListener::bind(http_addr).await?;
    let http_addr = http_listener.local_addr()?;

    let (reporter, health_service) = health_reporter();
    reporter
        .set_serving::<CoreServiceServer<CoreServiceImpl>>()
        .await;
    let ready = Arc::new(AtomicBool::new(true));
    let http_ready = Arc::clone(&ready);
    let core_service = CoreServiceServer::new(CoreServiceImpl::new(app_env.to_string()))
        .max_decoding_message_size(64 * 1024)
        .max_encoding_message_size(64 * 1024);

    let app = Router::new()
        .route("/livez", get(|| async { (StatusCode::OK, "ok") }))
        .route(
            "/readyz",
            get(move || {
                let ready = Arc::clone(&http_ready);
                async move {
                    if ready.load(Ordering::Acquire) {
                        (StatusCode::OK, "ok")
                    } else {
                        (StatusCode::SERVICE_UNAVAILABLE, "not ready")
                    }
                }
            }),
        )
        .route("/metrics", get(render_metrics));

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let grpc_shutdown_rx = shutdown_rx.clone();
    let mut grpc_task = tokio::spawn(async move {
        let server = Server::builder();
        let server = if let Some(tls) = tls {
            server.tls_config(tls)?
        } else {
            server
        };
        server
            .timeout(std::time::Duration::from_secs(10))
            .concurrency_limit_per_connection(64)
            .add_service(health_service)
            .add_service(core_service)
            .serve_with_incoming_shutdown(
                TcpListenerStream::new(grpc_listener),
                wait_for_shutdown(grpc_shutdown_rx),
            )
            .await
    });
    let mut http_task = tokio::spawn(async move {
        axum::serve(http_listener, app)
            .with_graceful_shutdown(wait_for_shutdown(shutdown_rx))
            .await
    });

    info!(
        event = "core.started",
        grpc_address = %grpc_addr,
        health_address = %http_addr
    );

    let mut grpc_finished = false;
    let mut http_finished = false;
    tokio::select! {
        signal = shutdown_signal() => {
            signal?;
            info!(event = "core.shutdown.requested");
        }
        result = &mut grpc_task => {
            grpc_finished = true;
            result??;
        }
        result = &mut http_task => {
            http_finished = true;
            result??;
        }
    }

    ready.store(false, Ordering::Release);
    reporter
        .set_not_serving::<CoreServiceServer<CoreServiceImpl>>()
        .await;
    let _ = shutdown_tx.send(true);
    if !grpc_finished {
        finish_task(&mut grpc_task).await?;
    }
    if !http_finished {
        finish_task(&mut http_task).await?;
    }
    close(pool).await;
    forumkit_telemetry::shutdown();
    info!(event = "core.stopped");
    Ok(())
}

async fn render_metrics() -> impl IntoResponse {
    let encoder = TextEncoder::new();
    let families = prometheus::gather();
    let mut output = Vec::new();
    match encoder.encode(&families, &mut output) {
        Ok(()) => (
            StatusCode::OK,
            [(http::header::CONTENT_TYPE, encoder.format_type().to_owned())],
            output,
        ),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            [(
                http::header::CONTENT_TYPE,
                "text/plain; charset=utf-8".to_owned(),
            )],
            b"metrics encoding failed".to_vec(),
        ),
    }
}

fn production_tls(
    app_env: &str,
) -> Result<Option<ServerTlsConfig>, Box<dyn std::error::Error + Send + Sync>> {
    if app_env != "production" {
        return Ok(None);
    }
    let certificate = fs::read(env::var("CORE_GRPC_SERVER_CERT")?)?;
    let private_key = fs::read(env::var("CORE_GRPC_SERVER_KEY")?)?;
    let client_ca = fs::read(env::var("CORE_GRPC_CLIENT_CA_CERT")?)?;
    Ok(Some(
        ServerTlsConfig::new()
            .identity(Identity::from_pem(certificate, private_key))
            .client_ca_root(Certificate::from_pem(client_ca)),
    ))
}

async fn wait_for_shutdown(mut receiver: watch::Receiver<bool>) {
    while !*receiver.borrow() {
        if receiver.changed().await.is_err() {
            break;
        }
    }
}

async fn shutdown_signal() -> io::Result<()> {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = terminate.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await
    }
}

async fn finish_task<T, E>(
    task: &mut JoinHandle<Result<T, E>>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>>
where
    E: std::error::Error + Send + Sync + 'static,
{
    match tokio::time::timeout(std::time::Duration::from_secs(10), task).await {
        Ok(Ok(Ok(_))) => Ok(()),
        Ok(Ok(Err(error))) => Err(Box::new(error)),
        Ok(Err(error)) => Err(Box::new(error)),
        Err(error) => Err(Box::new(error)),
    }
}

async fn healthcheck() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let configured_bind = env::var("CORE_HTTP_BIND").unwrap_or_else(|_| "0.0.0.0:7070".to_owned());
    let target = healthcheck_target(&configured_bind)?;
    let mut stream = TcpStream::connect(target).await?;
    stream
        .write_all(b"GET /readyz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await?;
    let mut response = Vec::new();
    stream.read_to_end(&mut response).await?;
    if response.starts_with(b"HTTP/1.1 200") || response.starts_with(b"HTTP/1.0 200") {
        Ok(())
    } else {
        Err("Core health endpoint did not return HTTP 200".into())
    }
}

fn healthcheck_target(configured_bind: &str) -> Result<SocketAddr, std::net::AddrParseError> {
    let bind: SocketAddr = configured_bind.parse()?;
    let address = match bind.ip() {
        IpAddr::V4(address) if address.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(address) if address.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        address => address,
    };
    Ok(SocketAddr::new(address, bind.port()))
}

#[cfg(test)]
mod tests {
    use super::healthcheck_target;

    #[test]
    fn healthcheck_uses_the_configured_port_and_a_loopback_for_wildcard_binds() {
        assert_eq!(
            healthcheck_target("0.0.0.0:7171").unwrap().to_string(),
            "127.0.0.1:7171"
        );
        assert_eq!(
            healthcheck_target("127.0.0.1:7172").unwrap().to_string(),
            "127.0.0.1:7172"
        );
    }
}
