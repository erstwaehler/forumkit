use std::{env, io, net::SocketAddr};

use forumkit_proto::mailer::v1::{
    GetServiceInfoRequest, GetServiceInfoResponse, SubmitEmailRequest, SubmitEmailResponse,
    mailer_service_server::{MailerService, MailerServiceServer},
};
use lettre::{
    Address, AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor, message::Mailbox,
};
use tonic::{Request, Response, Status, transport::Server};
use tonic_health::server::health_reporter;
use tracing::info;

#[tonic::async_trait]
trait EmailTransport: Send + Sync {
    async fn deliver(&self, job: &SubmitEmailRequest) -> Result<String, Status>;
}

fn mailer_bind(value: Option<&str>) -> Result<SocketAddr, std::net::AddrParseError> {
    value.unwrap_or("127.0.0.1:50053").parse()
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

        Ok(Self::new(&host, port_number))
    }

    fn new(host: &str, port: u16) -> Self {
        Self {
            smtp: AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(host)
                .port(port)
                .build(),
        }
    }
}

const SYNTHETIC_RECIPIENT_DOMAIN: &str = "forumkit.invalid";
const MAX_LOCAL_PART_LENGTH: usize = 64;

/// Accepts only a bare `local@forumkit.invalid` address. The check runs in the Mailer
/// before any SMTP connection exists, so a sink that does not enforce recipients
/// itself (or a different local listener on the sink port) never sees anything else.
/// Display names, quoted local parts, comments, whitespace and control characters are
/// rejected rather than normalized.
fn synthetic_recipient(value: &str) -> Option<Address> {
    let (local, domain) = value.split_once('@')?;
    if domain != SYNTHETIC_RECIPIENT_DOMAIN
        || local.is_empty()
        || local.len() > MAX_LOCAL_PART_LENGTH
        || !local
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'+' | b'-'))
        || local.starts_with('.')
        || local.ends_with('.')
        || local.contains("..")
    {
        return None;
    }
    value.parse().ok()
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
        if job.subject.contains(['\r', '\n']) {
            return Err(Status::invalid_argument("email subject is invalid"));
        }
        let recipient = synthetic_recipient(&job.recipient_address)
            .map(|address| Mailbox::new(None, address))
            .ok_or_else(|| {
                Status::invalid_argument("recipient must be a synthetic forumkit.invalid address")
            })?;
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
    let bind = env::var("MAILER_GRPC_BIND").ok();
    let address = mailer_bind(bind.as_deref())?;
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
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        thread,
        time::Duration,
    };

    use forumkit_proto::mailer::v1::SubmitEmailRequest;

    use super::{
        EmailTransport, MailpitTransport, allowed_mailpit_sink, mailer_bind, synthetic_recipient,
    };

    #[test]
    fn default_grpc_bind_is_loopback() {
        assert_eq!(mailer_bind(None).unwrap().to_string(), "127.0.0.1:50053");
        assert_eq!(
            mailer_bind(Some("0.0.0.0:50053")).unwrap().ip().to_string(),
            "0.0.0.0"
        );
    }

    /// A deliberately permissive local SMTP listener that accepts every command. It stands in
    /// for any unrelated process that happens to own the configured sink port.
    struct RogueSmtp {
        port: u16,
        connections: Arc<AtomicUsize>,
        transcript: Arc<std::sync::Mutex<Vec<u8>>>,
    }

    fn rogue_smtp() -> RogueSmtp {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
        let port = listener.local_addr().expect("listener address").port();
        let connections = Arc::new(AtomicUsize::new(0));
        let transcript = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (count, record) = (connections.clone(), transcript.clone());
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                count.fetch_add(1, Ordering::SeqCst);
                let record = record.clone();
                thread::spawn(move || {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let _ = stream.write_all(b"220 rogue ESMTP\r\n");
                    let mut in_data = false;
                    let mut buffer = [0_u8; 4096];
                    let mut pending = Vec::new();
                    while let Ok(read) = stream.read(&mut buffer) {
                        if read == 0 {
                            return;
                        }
                        record
                            .lock()
                            .expect("transcript lock")
                            .extend_from_slice(&buffer[..read]);
                        pending.extend_from_slice(&buffer[..read]);
                        while let Some(end) = pending.windows(2).position(|w| w == b"\r\n") {
                            let line: Vec<u8> = pending.drain(..end + 2).collect();
                            let text = String::from_utf8_lossy(&line).to_ascii_uppercase();
                            let reply: &[u8] = if in_data {
                                if line == b".\r\n" {
                                    in_data = false;
                                    b"250 queued\r\n"
                                } else {
                                    continue;
                                }
                            } else if text.starts_with("EHLO") {
                                b"250 rogue\r\n"
                            } else if text.starts_with("DATA") {
                                in_data = true;
                                b"354 go\r\n"
                            } else if text.starts_with("QUIT") {
                                let _ = stream.write_all(b"221 bye\r\n");
                                return;
                            } else {
                                b"250 ok\r\n"
                            };
                            if stream.write_all(reply).is_err() {
                                return;
                            }
                        }
                    }
                });
            }
        });
        RogueSmtp {
            port,
            connections,
            transcript,
        }
    }

    fn job(recipient: &str) -> SubmitEmailRequest {
        SubmitEmailRequest {
            job_id: "synthetic-job".to_owned(),
            recipient_address: recipient.to_owned(),
            template_id: "synthetic-template".to_owned(),
            subject: "Synthetic check".to_owned(),
            text_body: "Synthetic local development check only.".to_owned(),
        }
    }

    #[test]
    fn accepts_only_bare_synthetic_recipients() {
        for accepted in [
            "probe@forumkit.invalid",
            "a.b+c_d-e@forumkit.invalid",
            "0@forumkit.invalid",
        ] {
            assert!(synthetic_recipient(accepted).is_some(), "{accepted}");
        }
        let too_long = format!("{}@forumkit.invalid", "a".repeat(65));
        for rejected in [
            "",
            "probe@example.invalid",
            "probe@forumkit.invalid.example.com",
            "probe@sub.forumkit.invalid",
            "probe@FORUMKIT.INVALID",
            "probe@forumkit.invalid ",
            " probe@forumkit.invalid",
            "probe@forumkit.invalid\r\nRCPT TO:<victim@example.com>",
            "probe@forumkit.invalid,victim@example.com",
            "probe@forumkit.invalid;victim@example.com",
            "Name <probe@forumkit.invalid>",
            "\"probe\"@forumkit.invalid",
            "probe(comment)@forumkit.invalid",
            "a@b@forumkit.invalid",
            "@forumkit.invalid",
            ".probe@forumkit.invalid",
            "probe.@forumkit.invalid",
            "pr..obe@forumkit.invalid",
            "probe@forumkit.invalid>",
            "pröbe@forumkit.invalid",
            "probe@[127.0.0.1]",
            too_long.as_str(),
        ] {
            assert!(synthetic_recipient(rejected).is_none(), "{rejected:?}");
        }
    }

    #[tokio::test]
    async fn arbitrary_local_listener_never_receives_a_nonsynthetic_submission() {
        let rogue = rogue_smtp();
        let transport = MailpitTransport::new("127.0.0.1", rogue.port);
        for recipient in [
            "someone@example.com",
            "probe@example.invalid",
            "probe@forumkit.invalid,victim@example.com",
            "Name <probe@forumkit.invalid>",
        ] {
            let error = transport
                .deliver(&job(recipient))
                .await
                .expect_err("nonsynthetic recipient must be rejected");
            assert_eq!(error.code(), tonic::Code::InvalidArgument);
        }
        let mut injected = job("probe@forumkit.invalid");
        injected.subject = "Synthetic\r\nBcc: victim@example.com".to_owned();
        assert_eq!(
            transport
                .deliver(&injected)
                .await
                .expect_err("subject header injection must be rejected")
                .code(),
            tonic::Code::InvalidArgument
        );
        // Rejection happens before any socket is opened, so the listener saw nothing.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(rogue.connections.load(Ordering::SeqCst), 0);
        assert!(rogue.transcript.lock().expect("transcript lock").is_empty());
    }

    #[tokio::test]
    async fn synthetic_submission_reaches_the_configured_local_sink() {
        let rogue = rogue_smtp();
        let transport = MailpitTransport::new("127.0.0.1", rogue.port);
        transport
            .deliver(&job("probe@forumkit.invalid"))
            .await
            .expect("synthetic recipient is submitted");
        assert_eq!(rogue.connections.load(Ordering::SeqCst), 1);
        let transcript =
            String::from_utf8_lossy(&rogue.transcript.lock().expect("transcript lock")).to_string();
        assert!(transcript.contains("RCPT TO:<probe@forumkit.invalid>"));
        assert!(!transcript.contains("example.com"));
    }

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
