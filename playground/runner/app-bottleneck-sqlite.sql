-- SPDX-License-Identifier: MIT
.bail on
.headers off
.mode list
SELECT 'C3_PHASE|sqlite3|startup_complete';
CREATE TABLE items(id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL, value INTEGER NOT NULL);
CREATE TABLE mirror(id INTEGER PRIMARY KEY, value INTEGER NOT NULL);
SELECT 'C3_PHASE|sqlite3|bulk_index_join_begin';
WITH RECURSIVE seq(n) AS (
  VALUES(1)
  UNION ALL
  SELECT n + 1 FROM seq WHERE n < 1000
)
INSERT INTO items SELECT n, n % 17, n * 3 FROM seq;
INSERT INTO mirror SELECT id, value * 2 FROM items;
CREATE INDEX items_group_id ON items(group_id);
CREATE INDEX mirror_value ON mirror(value);
SELECT 'SQLITE_QUERY rows=' || count(*) || ' sum=' || sum(items.value + mirror.value)
  FROM items INDEXED BY items_group_id JOIN mirror USING(id) WHERE items.group_id >= 0;
SELECT 'C3_PHASE|sqlite3|bulk_index_join_complete';
BEGIN;
INSERT INTO items VALUES(1001, 1, 3003);
ROLLBACK;
SELECT 'SQLITE_CHECK rows=' || count(*) || ' integrity=' || (SELECT integrity_check FROM pragma_integrity_check);
WITH RECURSIVE spin(n, total) AS (
  VALUES(1, 1)
  UNION ALL
  SELECT n + 1, total + n + 1 FROM spin WHERE n < 100000
)
SELECT 'SQLITE_SPIN total=' || total FROM spin WHERE n = 100000;
SELECT 'SQLITE_OK version=' || sqlite_version() ||
  ' rows=' || (SELECT count(*) FROM items) ||
  ' sum=' || (SELECT sum(value) FROM items) ||
  ' groups=' || (SELECT count(*) FROM (SELECT group_id FROM items GROUP BY group_id)) ||
  ' rollback=' || CASE WHEN (SELECT count(*) FROM items) = 1000 THEN 'ok' ELSE 'bad' END ||
  ' integrity=' || (SELECT integrity_check FROM pragma_integrity_check);
