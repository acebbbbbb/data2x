-- DATA2X E2E 一次性 MySQL 8.0 夹具初始化（仅本机隔离 compose，公开的测试占位口令）。
-- 不是任何真实环境的账号/口令；mysql 服务只在 compose 内部网络可达，不发布宿主端口。
CREATE DATABASE IF NOT EXISTS e2e CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE e2e;

-- 只读账号：只授予 SELECT；REVOKE 演练用它验证 Data API 的只读账号不复用同步账号。
CREATE USER IF NOT EXISTS 'd2x_ro'@'%' IDENTIFIED WITH mysql_native_password BY 'd2x_e2e_ro_fixture_only';
GRANT SELECT ON e2e.* TO 'd2x_ro'@'%';

CREATE TABLE IF NOT EXISTS e2e_lob (
  id INT PRIMARY KEY,
  payload LONGTEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 4 MiB 单值 LOB（MySQL 8.0 默认 max_allowed_packet=64MiB）：用于大响应/大 LOB 压测。
INSERT IGNORE INTO e2e_lob (id, payload) VALUES (1, REPEAT('x', 4 * 1024 * 1024));
INSERT IGNORE INTO e2e_lob (id, payload) VALUES (2, REPEAT('y', 1024));
-- 9 MiB 单字段：超过 E2E 栈给 Data API 配的 8 MiB 单字段上限，必须被 413 拒绝。
INSERT IGNORE INTO e2e_lob (id, payload) VALUES (3, REPEAT('z', 9 * 1024 * 1024));
-- 第二行 4 MiB：与 id=1 一起组成 ~8 MiB 多行响应（仍低于 16 MiB 响应上限）。
INSERT IGNORE INTO e2e_lob (id, payload) VALUES (4, REPEAT('w', 4 * 1024 * 1024));

CREATE TABLE IF NOT EXISTS e2e_probe (
  id INT PRIMARY KEY,
  note VARCHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO e2e_probe (id, note) VALUES (1, 'data2x-e2e');
