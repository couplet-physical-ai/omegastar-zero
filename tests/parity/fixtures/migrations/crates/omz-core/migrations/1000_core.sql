CREATE SCHEMA IF NOT EXISTS omz;
CREATE TABLE omz.core_settings (key text PRIMARY KEY, value jsonb NOT NULL);
