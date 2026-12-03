use std::{sync::OnceLock, time::Instant};

use forumkit_proto::core::v1::{
    GetServiceInfoRequest, GetServiceInfoResponse, core_service_server::CoreService,
};
use prometheus::HistogramVec;
use tonic::{Request, Response, Status};
use tracing_opentelemetry::OpenTelemetrySpanExt;

static RPC_DURATION: OnceLock<HistogramVec> = OnceLock::new();

fn rpc_duration() -> &'static HistogramVec {
    RPC_DURATION.get_or_init(|| {
        prometheus::register_histogram_vec!(
            "forumkit_rpc_request_duration_seconds",
            "gRPC request duration in seconds",
            &["service", "method"]
        )
        .expect("static Core request metric has a valid descriptor")
    })
}

#[derive(Clone)]
pub struct CoreServiceImpl {
    environment: String,
}

impl CoreServiceImpl {
    pub fn new(environment: String) -> Self {
        Self { environment }
    }
}

#[tonic::async_trait]
impl CoreService for CoreServiceImpl {
    async fn get_service_info(
        &self,
        request: Request<GetServiceInfoRequest>,
    ) -> Result<Response<GetServiceInfoResponse>, Status> {
        let parent = opentelemetry::global::get_text_map_propagator(|propagator| {
            propagator.extract(&GrpcMetadataExtractor(request.metadata()))
        });
        let span = tracing::info_span!(
            "grpc.server",
            rpc.system = "grpc",
            rpc.service = "forumkit.core.v1.CoreService",
            rpc.method = "GetServiceInfo"
        );
        let started = Instant::now();
        let _ = span.set_parent(parent);
        let _entered = span.enter();
        let response = Response::new(GetServiceInfoResponse {
            service_name: "forumkit-core".to_owned(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
            environment: self.environment.clone(),
        });
        rpc_duration()
            .with_label_values(&["core", "GetServiceInfo"])
            .observe(started.elapsed().as_secs_f64());
        Ok(response)
    }
}

struct GrpcMetadataExtractor<'a>(&'a tonic::metadata::MetadataMap);

impl opentelemetry::propagation::Extractor for GrpcMetadataExtractor<'_> {
    fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key).and_then(|value| value.to_str().ok())
    }

    fn keys(&self) -> Vec<&str> {
        vec!["traceparent", "tracestate"]
    }
}
