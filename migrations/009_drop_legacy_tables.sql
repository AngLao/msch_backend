-- 当前 Live/History 数据已稳定，删除仅用于旧数据导入与回退核对的历史表。
-- 本迁移不可逆；执行前必须按 SERVER.md 第 5 节完成数据库备份。
DROP TABLE IF EXISTS desk.hidden_desks;
DROP TABLE IF EXISTS desk.score_records;
DROP TABLE IF EXISTS desk.desk_members;
DROP TABLE IF EXISTS desk.desks;
