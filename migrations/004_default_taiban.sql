-- 新开房间默认开启台板；为升级前已进行中且尚未创建台板成员的场次补齐。
WITH inserted AS (
  INSERT INTO desk.live_members
    (game_id, user_id, name, color, total_score, is_tai_ban)
  SELECT g.id, '888888888888888888888888', '台板', '#B7791F', 0, true
  FROM desk.live_games g
  WHERE g.status = 1
    AND NOT EXISTS (
      SELECT 1
      FROM desk.live_members m
      WHERE m.game_id = g.id AND m.user_id = '888888888888888888888888'
    )
  ON CONFLICT (game_id, user_id) DO NOTHING
  RETURNING game_id
)
UPDATE desk.live_games g
SET revision = revision + 1
FROM inserted i
WHERE g.id = i.game_id;
