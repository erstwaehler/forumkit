#!/bin/sh
set -eu

: "${PGHOST:?PGHOST must be set}"
: "${PGPORT:?PGPORT must be set}"
: "${PGUSER:?PGUSER must be set}"
: "${PGDATABASE:?PGDATABASE must be set}"
: "${PGPASSWORD:?PGPASSWORD must be set}"
: "${CORE_APP_DB_PASSWORD:?CORE_APP_DB_PASSWORD must be set}"
: "${CORE_MIGRATION_DB_PASSWORD:?CORE_MIGRATION_DB_PASSWORD must be set}"
: "${IDENTITY_APP_DB_PASSWORD:?IDENTITY_APP_DB_PASSWORD must be set}"
: "${IDENTITY_MIGRATION_DB_PASSWORD:?IDENTITY_MIGRATION_DB_PASSWORD must be set}"

psql --no-psqlrc --set=ON_ERROR_STOP=1 --username "$PGUSER" --dbname "$PGDATABASE" \
  --set=core_app_password="$CORE_APP_DB_PASSWORD" \
  --set=core_migration_password="$CORE_MIGRATION_DB_PASSWORD" \
  --set=identity_app_password="$IDENTITY_APP_DB_PASSWORD" \
  --set=identity_migration_password="$IDENTITY_MIGRATION_DB_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE %I', 'forumkit_core_app')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'forumkit_core_app') \gexec
ALTER ROLE forumkit_core_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'core_app_password';
SELECT format('CREATE ROLE %I', 'forumkit_core_migrator')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'forumkit_core_migrator') \gexec
ALTER ROLE forumkit_core_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'core_migration_password';
SELECT format('CREATE ROLE %I', 'forumkit_identity_app')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'forumkit_identity_app') \gexec
ALTER ROLE forumkit_identity_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'identity_app_password';
SELECT format('CREATE ROLE %I', 'forumkit_identity_migrator')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'forumkit_identity_migrator') \gexec
ALTER ROLE forumkit_identity_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'identity_migration_password';
SELECT 'CREATE DATABASE forumkit_core OWNER forumkit_core_migrator'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'forumkit_core') \gexec
SELECT 'CREATE DATABASE forumkit_identity OWNER forumkit_identity_migrator'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'forumkit_identity') \gexec
ALTER DATABASE forumkit_core OWNER TO forumkit_core_migrator;
ALTER DATABASE forumkit_identity OWNER TO forumkit_identity_migrator;
REVOKE ALL ON DATABASE forumkit_core FROM PUBLIC, forumkit_core_app;
REVOKE ALL ON DATABASE forumkit_identity FROM PUBLIC, forumkit_identity_app;
GRANT CONNECT ON DATABASE forumkit_core TO forumkit_core_app;
GRANT CONNECT ON DATABASE forumkit_identity TO forumkit_identity_app;
SQL

psql --no-psqlrc --set=ON_ERROR_STOP=1 --username "$PGUSER" --dbname forumkit_core <<'SQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS core;
ALTER SCHEMA core OWNER TO forumkit_core_migrator;
REVOKE ALL ON SCHEMA core FROM PUBLIC, forumkit_core_app;
GRANT USAGE ON SCHEMA core TO forumkit_core_app;
REVOKE ALL ON ALL TABLES IN SCHEMA core FROM PUBLIC, forumkit_core_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA core TO forumkit_core_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA core FROM PUBLIC, forumkit_core_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA core TO forumkit_core_app;
ALTER DEFAULT PRIVILEGES FOR ROLE forumkit_core_migrator IN SCHEMA core
  REVOKE ALL ON TABLES FROM PUBLIC, forumkit_core_app;
ALTER DEFAULT PRIVILEGES FOR ROLE forumkit_core_migrator IN SCHEMA core
  REVOKE ALL ON SEQUENCES FROM PUBLIC, forumkit_core_app;
ALTER DEFAULT PRIVILEGES FOR ROLE forumkit_core_migrator IN SCHEMA core
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO forumkit_core_app;
ALTER DEFAULT PRIVILEGES FOR ROLE forumkit_core_migrator IN SCHEMA core
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO forumkit_core_app;
SQL

psql --no-psqlrc --set=ON_ERROR_STOP=1 --username "$PGUSER" --dbname forumkit_identity <<'SQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS identity;
ALTER SCHEMA identity OWNER TO forumkit_identity_migrator;
REVOKE ALL ON SCHEMA identity FROM PUBLIC, forumkit_identity_app;
GRANT USAGE ON SCHEMA identity TO forumkit_identity_app;
REVOKE ALL ON ALL TABLES IN SCHEMA identity FROM PUBLIC, forumkit_identity_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA identity TO forumkit_identity_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA identity FROM PUBLIC, forumkit_identity_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA identity TO forumkit_identity_app;
ALTER DEFAULT PRIVILEGES FOR ROLE forumkit_identity_migrator IN SCHEMA identity
  REVOKE ALL ON TABLES FROM PUBLIC, forumkit_identity_app;
ALTER DEFAULT PRIVILEGES FOR ROLE forumkit_identity_migrator IN SCHEMA identity
  REVOKE ALL ON SEQUENCES FROM PUBLIC, forumkit_identity_app;
ALTER DEFAULT PRIVILEGES FOR ROLE forumkit_identity_migrator IN SCHEMA identity
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO forumkit_identity_app;
ALTER DEFAULT PRIVILEGES FOR ROLE forumkit_identity_migrator IN SCHEMA identity
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO forumkit_identity_app;
SQL
