use std::{env, io, str::FromStr};

use forumkit_proto::mailer::v1::{
    GetServiceInfoRequest, GetServiceInfoResponse, SubmitEmailRequest, SubmitEmailResponse,
    mailer_service_server::{MailerService, MailerServiceServer},
};
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor, message::Mailbox};
use tonic::{Request, Response, Status, transport::Server};
use tonic_health::server::health_reporter;
use tracing::info;

#[tonic::async_trait]
trait EmailTransport: Send + Sync {
    async fn deliver(&self, job: &SubmitEmailRequest) -> Result<String, Status>;
}

struct MailpitTransport {
    smtp: AsyncSmtpTransport<Tokio1Executor>,
}

impl MailpitTransport {
    fn from_environment() -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let environment = env::var("APP_ENV")?;
        let host = env::var("EMAIL_SINK_HOST")?;
        let port = env::var("EMAIL_SINK_PORT")?;
        let native = env::var("EMAIL_SINK_ADAPTER").as_deref() == Ok("native-mailpit");
        let port_number: u16 = port.parse()?;
        if !allowed_mailpit_sink(&environment, &host, port_number, native) {
            return Err(
                "mailer requires the Compose Mailpit sink or explicit native loopback Mailpit"
                    .into(),
            );
        }

        Ok(Self {
            smtp: AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&host)
                .port(port_number)
                .build(),
        })
    }
}

fn allowed_mailpit_sink(environment: &str, host: &str, port: u16, native: bool) -> bool {
    environment == "development"
        && ((!native && host == "mailpit" && port == 1025)
            || (native && host == "127.0.0.1" && port >= 1024))
}

#[tonic::async_trait]
impl EmailTransport for MailpitTransport {
    async fn deliver(&self, job: &SubmitEmailRequest) -> Result<String, Status> {
        if job.text_body.len() > 48 * 1024 || job.subject.len() > 200 {
            return Err(Status::invalid_argument(
                "email job exceeds the local size limit",
            ));
        }
        let recipient = Mailbox::from_str(&job.recipient_address)
            .map_err(|_| Status::invalid_argument("recipient address is invalid"))?;
        let message = Message::builder()
            .from(
                "ForumKit Development <noreply@forumkit.invalid>"
                    .parse()
                    .map_err(|_| Status::internal("local sender configuration is invalid"))?,
            )
            .to(recipient)
            .subject(&job.subject)
            .body(job.text_body.clone())
            .map_err(|_| Status::invalid_argument("email job could not be formatted"))?;
        let response = self
            .smtp
            .send(message)
            .await
            .map_err(|_| Status::unavailable("local email sink is unavailable"))?;
        Ok(response.message().collect::<Vec<_>>().join("\n"))
    }
}

struct MailerServiceImpl<T> {
    environment: String,
    transport: T,
}

#[tonic::async_trait]
impl<T: EmailTransport + 'static> MailerService for MailerServiceImpl<T> {
    async fn get_service_info(
        &self,
        _: Request<GetServiceInfoRequest>,
    ) -> Result<Response<GetServiceInfoResponse>, Status> {
        Ok(Response::new(GetServiceInfoResponse {
            service_name: "forumkit-mailer".to_owned(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
            environment: self.environment.clone(),
        }))
    }

    async fn submit_email(
        &self,
        request: Request<SubmitEmailRequest>,
    ) -> Result<Response<SubmitEmailResponse>, Status> {
        let job = request.into_inner();
        if job.job_id.is_empty() || job.template_id.is_empty() {
            return Err(Status::invalid_argument(
                "job_id and template_id are required",
            ));
        }
        let local_sink_id = self.transport.deliver(&job).await?;
        Ok(Response::new(SubmitEmailResponse {
            job_id: job.job_id,
            local_sink_id,
        }))
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let environment = env::var("APP_ENV")?;
    if !matches!(environment.as_str(), "development" | "test" | "production") {
        return Err("APP_ENV must be development, test, or production".into());
    }
    forumkit_telemetry::init("forumkit-mailer")?;
    let transport = MailpitTransport::from_environment()?;
    let address = env::var("MAILER_GRPC_BIND").unwrap_or_else(|_| "0.0.0.0:50053".to_owned());
    let address = address.parse()?;
    let service = MailerServiceServer::new(MailerServiceImpl {
        environment,
        transport,
    })
    .max_decoding_message_size(64 * 1024)
    .max_encoding_message_size(64 * 1024);
    let (reporter, health_service) = health_reporter();
    reporter
        .set_serving::<MailerServiceServer<MailerServiceImpl<MailpitTransport>>>()
        .await;
    info!(event = "mailer.started", grpc_address = %address, delivery_adapter = "mailpit");
    let result = Server::builder()
        .add_service(health_service)
        .add_service(service)
        .serve_with_shutdown(address, async {
            if let Err(error) = shutdown_signal().await {
                tracing::error!(event = "mailer.shutdown_signal_failed", error = %error);
            }
        })
        .await;
    reporter
        .set_not_serving::<MailerServiceServer<MailerServiceImpl<MailpitTransport>>>()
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

#[cfg(test)]
mod tests {
    use super::allowed_mailpit_sink;

    #[test]
    fn preserves_compose_sink_and_requires_explicit_native_loopback() {
        assert!(allowed_mailpit_sink("development", "mailpit", 1025, false));
        assert!(allowed_mailpit_sink(
            "development",
            "127.0.0.1",
            41000,
            true
        ));
        for host in [
            "smtp.example.invalid",
            "0.0.0.0",
            "localhost",
            "127.0.0.1.example.invalid",
        ] {
            assert!(!allowed_mailpit_sink("development", host, 41000, true));
        }
        assert!(!allowed_mailpit_sink(
            "production",
            "127.0.0.1",
            41000,
            true
        ));
        assert!(!allowed_mailpit_sink("test", "mailpit", 1025, false));
        assert!(!allowed_mailpit_sink(
            "development",
            "127.0.0.1",
            41000,
            false
        ));
        assert!(!allowed_mailpit_sink(
            "development",
            "mailpit",
            41000,
            false
        ));
        assert!(!allowed_mailpit_sink("development", "127.0.0.1", 25, true));
    }
}
