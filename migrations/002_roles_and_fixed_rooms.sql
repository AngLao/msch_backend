ALTER TABLE desk.users
  ADD COLUMN role varchar(16) NOT NULL DEFAULT 'user'
  CHECK (role IN ('user', 'admin'));

ALTER TABLE desk.desks
  ADD COLUMN room_no smallint CHECK (room_no IS NULL OR room_no BETWEEN 1 AND 3);

-- 旧的自由开桌不再允许继续计分；保留成员和流水，统一转为已结束。
UPDATE desk.desks
SET status = 2,
    end_time = COALESCE(end_time, now()),
    scores_at = clock_timestamp(),
    update_time = now()
WHERE status = 1;

CREATE UNIQUE INDEX uq_desks_active_room
  ON desk.desks (room_no)
  WHERE status = 1 AND room_no IS NOT NULL;

CREATE INDEX idx_desks_room_time
  ON desk.desks (room_no, create_time DESC, id DESC);
