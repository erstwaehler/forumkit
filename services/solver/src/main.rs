use std::{env, fs, io};

use forumkit_allocation::{AllocationError, Allocator};
use forumkit_proto::solver::v1::{
    GetServiceInfoRequest, GetServiceInfoResponse, SolveRequest, SolveResponse,
    solver_service_server::{SolverService, SolverServiceServer},
};
use tonic::transport::{Certificate, Identity, Server, ServerTlsConfig};
use tonic::{Request, Response, Status};
use tonic_health::server::health_reporter;
use tracing::info;

struct SolverServiceImpl {
    environment: String,
    allocator: NoAlgorithmSelected,
}

struct NoAlgorithmSelected;

impl Allocator for NoAlgorithmSelected {
    fn solve(
        &self,
        _request: forumkit_proto::solver::v1::SolveRequest,
    ) -> Result<forumkit_proto::solver::v1::SolveResponse, AllocationError> {
        Err(AllocationError::AlgorithmNotSelected)
    }
}

#[tonic::async_trait]
impl SolverService for SolverServiceImpl {
    async fn get_service_info(
        &self,
        _: Request<GetServiceInfoRequest>,
    ) -> Result<Response<GetServiceInfoResponse>, Status> {
        Ok(Response::new(GetServiceInfoResponse {
            service_name: "forumkit-solver".to_owned(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
            environment: self.environment.clone(),
        }))
    }

    async fn solve(
        &self,
        request: Request<SolveRequest>,
    ) -> Result<Response<SolveResponse>, Status> {
        match self.allocator.solve(request.into_inner()) {
            Ok(response) => Ok(Response::new(response)),
            Err(AllocationError::AlgorithmNotSelected) => Err(Status::unimplemented(
                "allocation algorithm selection is pending benchmark evaluation",
            )),
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let environment = env::var("APP_ENV")?;
    if !matches!(environment.as_str(), "development" | "test" | "production") {
        return Err("APP_ENV must be development, test, or production".into());
    }
    forumkit_telemetry::init("forumkit-solver")?;
    let tls = production_tls(&environment)?;
    let address = env::var("SOLVER_GRPC_BIND").unwrap_or_else(|_| "0.0.0.0:50052".to_owned());
    let address = address.parse()?;
    let service = SolverServiceServer::new(SolverServiceImpl {
        environment,
        allocator: NoAlgorithmSelected,
    })
    .max_decoding_message_size(64 * 1024)
    .max_encoding_message_size(64 * 1024);
    let (reporter, health_service) = health_reporter();
    reporter
        .set_serving::<SolverServiceServer<SolverServiceImpl>>()
        .await;
    info!(event = "solver.started", grpc_address = %address);
    let server = Server::builder();
    let mut server = if let Some(tls) = tls {
        server.tls_config(tls)?
    } else {
        server
    };
    let result = server
        .add_service(health_service)
        .add_service(service)
        .serve_with_shutdown(address, async {
            if let Err(error) = shutdown_signal().await {
                tracing::error!(event = "solver.shutdown_signal_failed", error = %error);
            }
        })
        .await;
    reporter
        .set_not_serving::<SolverServiceServer<SolverServiceImpl>>()
        .await;
    forumkit_telemetry::shutdown();
    result?;
    Ok(())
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

fn production_tls(
    app_env: &str,
) -> Result<Option<ServerTlsConfig>, Box<dyn std::error::Error + Send + Sync>> {
    if app_env != "production" {
        return Ok(None);
    }
    let certificate = fs::read(env::var("SOLVER_GRPC_SERVER_CERT")?)?;
    let private_key = fs::read(env::var("SOLVER_GRPC_SERVER_KEY")?)?;
    let client_ca = fs::read(env::var("SOLVER_GRPC_CLIENT_CA_CERT")?)?;
    Ok(Some(
        ServerTlsConfig::new()
            .identity(Identity::from_pem(certificate, private_key))
            .client_ca_root(Certificate::from_pem(client_ca)),
    ))
}
