-- Runs once when the compose MySQL volume is first created. The app user and main
-- database come from MYSQL_USER / MYSQL_DATABASE; this adds the integration-test schema.
CREATE DATABASE IF NOT EXISTS resolve_test CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
GRANT ALL PRIVILEGES ON resolve_test.* TO 'resolve'@'%';
