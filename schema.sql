-- FalaAí — tabelas MySQL (só precisas disto se usares MySQL no painel;
-- com SQLite o api.php cria as tabelas sozinho).
CREATE TABLE IF NOT EXISTS users (
  email VARCHAR(255) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  salt VARCHAR(64) NOT NULL,
  hash VARCHAR(255) NOT NULL,
  created_at VARCHAR(32) NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token VARCHAR(128) PRIMARY KEY,
  email VARCHAR(255) NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS progress (
  email VARCHAR(255) PRIMARY KEY,
  xp INT NOT NULL DEFAULT 0,
  coins INT NOT NULL DEFAULT 0,
  level VARCHAR(16) NULL,
  language VARCHAR(5) NOT NULL DEFAULT 'en',
  minutes INT NOT NULL DEFAULT 0,
  quiz_done INT NOT NULL DEFAULT 0,
  lesson_done INT NOT NULL DEFAULT 0,
  swear INT NOT NULL DEFAULT 1,
  luna_pt INT NOT NULL DEFAULT 1,
  updated_at VARCHAR(32) NOT NULL
);
