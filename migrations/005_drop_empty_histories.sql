-- 清理无真实用户成员（仅有台板/虚拟成员或无成员）且无给分流水的历史对局，
-- 并移除对应的已结束空房间记录。

CREATE TEMP TABLE empty_history_games AS
SELECT g.game_id
FROM desk.history_games g
WHERE g.record_count = 0
  AND NOT EXISTS (
    SELECT 1
    FROM desk.history_members m
    WHERE m.game_id = g.game_id
      AND m.is_tai_ban = false
      AND m.is_virtual = false
  )
  AND NOT EXISTS (
    SELECT 1
    FROM desk.history_records r
    WHERE r.game_id = g.game_id
  );

ALTER TABLE desk.history_games DISABLE TRIGGER history_games_immutable;
ALTER TABLE desk.history_members DISABLE TRIGGER history_members_immutable;
ALTER TABLE desk.history_records DISABLE TRIGGER history_records_immutable;
ALTER TABLE desk.history_feed_events DISABLE TRIGGER history_feed_events_immutable;

DELETE FROM desk.history_feed_events
WHERE game_id IN (SELECT game_id FROM empty_history_games);
DELETE FROM desk.history_visibility
WHERE game_id IN (SELECT game_id FROM empty_history_games);
DELETE FROM desk.history_records
WHERE game_id IN (SELECT game_id FROM empty_history_games);
DELETE FROM desk.history_members
WHERE game_id IN (SELECT game_id FROM empty_history_games);
DELETE FROM desk.history_games
WHERE game_id IN (SELECT game_id FROM empty_history_games);

ALTER TABLE desk.history_games ENABLE TRIGGER history_games_immutable;
ALTER TABLE desk.history_members ENABLE TRIGGER history_members_immutable;
ALTER TABLE desk.history_records ENABLE TRIGGER history_records_immutable;
ALTER TABLE desk.history_feed_events ENABLE TRIGGER history_feed_events_immutable;

DELETE FROM desk.outbox_messages
WHERE game_id IN (SELECT game_id FROM empty_history_games);

DROP TABLE empty_history_games;

DELETE FROM desk.live_games lg
WHERE lg.status = 2
  AND NOT EXISTS (
    SELECT 1
    FROM desk.live_members m
    WHERE m.game_id = lg.id
      AND m.is_tai_ban = false
      AND m.is_virtual = false
  )
  AND NOT EXISTS (
    SELECT 1
    FROM desk.live_records r
    WHERE r.game_id = lg.id
  );
