use std::{env, io, str::FromStr, time::Duration};

use sqlx::{
    PgPool,
    postgres::{PgConnectOptions, PgPoolOptions, PgSslMode},
};

pub async fn connect_core_runtime(database_url: &str) -> Result<PgPool, sqlx::Error> {
    connect(database_url).await
}

pub async fn connect_core_migrator(database_url: &str) -> Result<PgPool, sqlx::Error> {
    connect(database_url).await
}

async fn connect(database_url: &str) -> Result<PgPool, sqlx::Error> {
    let app_env = env::var("APP_ENV")
        .map_err(|_| configuration_error("APP_ENV must be set before connecting to PostgreSQL"))?;
    let ca_file = if app_env == "production" {
        Some(env::var("DATABASE_TLS_CA_FILE").map_err(|_| {
            configuration_error("Production PostgreSQL connections require DATABASE_TLS_CA_FILE")
        })?)
    } else {
        None
    };
    let options = connection_options(database_url, &app_env, ca_file.as_deref())?;

    PgPoolOptions::new()
        .max_connections(4)
        .min_connections(0)
        .acquire_timeout(Duration::from_secs(5))
        .idle_timeout(Duration::from_secs(30))
        .max_lifetime(Duration::from_secs(300))
        .after_connect(|connection, _| {
            Box::pin(async move {
                sqlx::query("SET search_path TO core")
                    .execute(connection)
                    .await?;
                Ok(())
            })
        })
        .connect_with(options)
        .await
}

fn connection_options(
    database_url: &str,
    app_env: &str,
    ca_file: Option<&str>,
) -> Result<PgConnectOptions, sqlx::Error> {
    let options = PgConnectOptions::from_str(database_url)?;
    match app_env {
        "development" | "test" => Ok(options),
        "production" => {
            let ca_file = ca_file
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| {
                    configuration_error(
                        "Production PostgreSQL connections require DATABASE_TLS_CA_FILE",
                    )
                })?;
            Ok(options
                .ssl_mode(PgSslMode::VerifyFull)
                .ssl_root_cert(ca_file))
        }
        _ => Err(configuration_error(
            "APP_ENV must be development, test, or production",
        )),
    }
}

fn configuration_error(message: &'static str) -> sqlx::Error {
    sqlx::Error::Configuration(Box::new(io::Error::new(
        io::ErrorKind::InvalidInput,
        message,
    )))
}

pub async fn migrate_core(pool: &PgPool) -> Result<(), sqlx::migrate::MigrateError> {
    sqlx::query("CREATE SCHEMA IF NOT EXISTS core")
        .execute(pool)
        .await
        .map_err(sqlx::migrate::MigrateError::Execute)?;
    sqlx::migrate!().run(pool).await
}

pub async fn check_connection(pool: &PgPool) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT 1").execute(pool).await.map(|_| ())
}

pub async fn close(pool: PgPool) {
    pool.close().await;
}

#[cfg(test)]
mod tests {
    use super::connection_options;

    #[test]
    fn production_database_connections_require_a_ca_file() {
        let error = connection_options(
            "postgres://forumkit@example.invalid/forumkit",
            "production",
            None,
        )
        .expect_err("production PostgreSQL must fail closed without a CA file");

        assert!(error.to_string().contains("DATABASE_TLS_CA_FILE"));
    }

    #[test]
    fn invalid_runtime_environments_are_rejected() {
        let error = connection_options(
            "postgres://forumkit@example.invalid/forumkit",
            "staging",
            None,
        )
        .expect_err("unknown environments must not silently use insecure TLS defaults");

        assert!(error.to_string().contains("APP_ENV"));
    }
}
