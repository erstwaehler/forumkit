use std::time::Duration;

use sqlx::{PgPool, postgres::PgPoolOptions};

pub async fn connect_core_runtime(database_url: &str) -> Result<PgPool, sqlx::Error> {
    connect(database_url).await
}

pub async fn connect_core_migrator(database_url: &str) -> Result<PgPool, sqlx::Error> {
    connect(database_url).await
}

async fn connect(database_url: &str) -> Result<PgPool, sqlx::Error> {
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
        .connect(database_url)
        .await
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
