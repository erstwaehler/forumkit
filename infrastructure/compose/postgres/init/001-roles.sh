#!/bin/sh
set -eu

psql --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --set=core_app_password="$CORE_APP_DB_PASSWORD" \
  --set=core_migration_password="$CORE_MIGRATION_DB_PASSWORD" \
  --set=identity_app_password="$IDENTITY_APP_DB_PASSWORD" \
  --set=identity_migration_password="$IDENTITY_MIGRATION_DB_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE forumkit_core_app LOGIN PASSWORD %L', :'core_app_password') \gexec
SELECT format('CREATE ROLE forumkit_core_migrator LOGIN PASSWORD %L', :'core_migration_password') \gexec
SELECT format('CREATE ROLE forumkit_identity_app LOGIN PASSWORD %L', :'identity_app_password') \gexec
SELECT format('CREATE ROLE forumkit_identity_migrator LOGIN PASSWORD %L', :'identity_migration_password') \gexec
SELECT format('CREATE DATABASE forumkit_core OWNER forumkit_core_migrator') \gexec
SELECT format('CREATE DATABASE forumkit_identity OWNER forumkit_identity_migrator') \gexec
REVOKE ALL ON DATABASE forumkit_core FROM PUBLIC;
REVOKE ALL ON DATABASE forumkit_identity FROM PUBLIC;
SQL

psql --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname forumkit_core <<'SQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA core AUTHORIZATION forumkit_core_migrator;
REVOKE ALL ON SCHEMA core FROM PUBLIC;
GRANT CONNECT ON DATABASE forumkit_core TO forumkit_core_app;
GRANT USAGE ON SCHEMA core TO forumkit_core_app;
ALTER DEFAULT PRIVILEGES FOR ROLE forumkit_core_migrator IN SCHEMA core
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO forumkit_core_app;
ALTER DEFAULT PRIVILEGES FOR ROLE forumkit_core_migrator IN SCHEMA core
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO forumkit_core_app;
SQL

psql --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname forumkit_identity <<'SQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA identity AUTHORIZATION forumkit_identity_migrator;
REVOKE ALL ON SCHEMA identity FROM PUBLIC;
GRANT CONNECT ON DATABASE forumkit_identity TO forumkit_identity_app;
GRANT USAGE ON SCHEMA identity TO forumkit_identity_app;
ALTER DEFAULT PRIVILEGES FOR ROLE forumkit_identity_migrator IN SCHEMA identity
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO forumkit_identity_app;
ALTER DEFAULT PRIVILEGES FOR ROLE forumkit_identity_migrator IN SCHEMA identity
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO forumkit_identity_app;
SQL
