-- SPDX-License-Identifier: MIT
.bail on
.headers off
.mode list
SELECT 'C3_PHASE|sqlite3|startup_complete';
SELECT 'C3_PHASE|sqlite3|schema_begin';
CREATE TABLE items(id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL, value INTEGER NOT NULL);
CREATE TABLE mirror(id INTEGER PRIMARY KEY, value INTEGER NOT NULL);
SELECT 'C3_PHASE|sqlite3|schema_complete';
SELECT 'C3_PHASE|sqlite3|insert_begin';
WITH RECURSIVE seq(n) AS (
  VALUES(1)
  UNION ALL
  SELECT n + 1 FROM seq WHERE n < 1000
)
INSERT INTO items SELECT n, n % 17, n * 3 FROM seq;
INSERT INTO mirror SELECT id, value * 2 FROM items;
SELECT 'C3_PHASE|sqlite3|insert_complete';
SELECT 'C3_PHASE|sqlite3|index_begin';
CREATE INDEX items_group_id ON items(group_id);
CREATE INDEX mirror_value ON mirror(value);
SELECT 'C3_PHASE|sqlite3|index_complete';
SELECT 'C3_PHASE|sqlite3|join_begin';
SELECT 'SQLITE_QUERY rows=' || count(*) || ' sum=' || sum(items.value + mirror.value)
  FROM items INDEXED BY items_group_id JOIN mirror USING(id) WHERE items.group_id >= 0;
SELECT 'C3_PHASE|sqlite3|join_complete';
SELECT 'C3_PHASE|sqlite3|transaction_begin';
BEGIN;
INSERT INTO items VALUES(1001, 1, 3003);
ROLLBACK;
SELECT 'SQLITE_TRANSACTION rollback=' || CASE WHEN (SELECT count(*) FROM items) = 1000 THEN 'ok' ELSE 'bad' END;
SELECT 'C3_PHASE|sqlite3|transaction_complete';
SELECT 'C3_PHASE|sqlite3|integrity_begin';
SELECT 'SQLITE_INTEGRITY result=' || (SELECT integrity_check FROM pragma_integrity_check);
SELECT 'C3_PHASE|sqlite3|integrity_complete';
SELECT 'C3_PHASE|sqlite3|aggregate_begin';
SELECT 'SQLITE_AGGREGATE rows=' || count(*) || ' sum=' || sum(value) ||
  ' groups=' || (SELECT count(*) FROM (SELECT group_id FROM items GROUP BY group_id)) FROM items;
SELECT 'C3_PHASE|sqlite3|aggregate_complete';
SELECT 'C3_PHASE|sqlite3|recursive_sum_begin';
WITH RECURSIVE spin(n, total) AS (
  VALUES(1, 1)
  UNION ALL
  SELECT n + 1, total + n + 1 FROM spin WHERE n < 100000
)
SELECT 'SQLITE_SPIN total=' || total FROM spin WHERE n = 100000;
SELECT 'C3_PHASE|sqlite3|recursive_sum_complete';
SELECT 'C3_PHASE|sqlite3|final_verification_begin';
SELECT 'SQLITE_OK version=' || sqlite_version() ||
  ' rows=' || (SELECT count(*) FROM items) ||
  ' sum=' || (SELECT sum(value) FROM items) ||
  ' groups=' || (SELECT count(*) FROM (SELECT group_id FROM items GROUP BY group_id)) ||
  ' rollback=' || CASE WHEN (SELECT count(*) FROM items) = 1000 THEN 'ok' ELSE 'bad' END ||
  ' integrity=' || (SELECT integrity_check FROM pragma_integrity_check);
SELECT 'C3_PHASE|sqlite3|final_verification_complete';
SELECT 'C3_PHASE|sqlite3|shutdown_begin';
