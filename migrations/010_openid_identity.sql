-- 用户身份统一为微信 openid：
-- 1. 为资料目录增加 profile_updated_at（profileUpdatedAt）；
-- 2. 规范化已注销用户旧的 openid 占位值；
-- 3. 将实时、历史、语音、管理员与 Outbox 中的用户标识列从内部成员 id 迁移为 openid。
-- 历史快照的 content_hash 及 history_feed_events 中的 contentHash 由迁移执行器
-- （scripts/migrate.ts，需在应用该文件时执行）按 openid 重新计算；执行前必须备份数据库。

ALTER TABLE desk.users
  ADD COLUMN profile_updated_at timestamptz NOT NULL DEFAULT now();

UPDATE desk.users
SET profile_updated_at = COALESCE(update_time, create_time, now());

-- 旧版 /user/logOff 会把 openid 改写为 deleted:<内部 id>，不符合 openid 格式；
-- 统一规范为合法且稳定的标识，历史快照迁移后仍能对应到已注销用户记录。
UPDATE desk.users
SET openid = 'deleted_' || id
WHERE openid !~ '^[A-Za-z0-9_-]{1,64}$';

-- 历史表不可变触发器在数据迁移期间临时关闭；历史流水外键在父键改写期间移除。
ALTER TABLE desk.history_games DISABLE TRIGGER history_games_immutable;
ALTER TABLE desk.history_members DISABLE TRIGGER history_members_immutable;
ALTER TABLE desk.history_records DISABLE TRIGGER history_records_immutable;
ALTER TABLE desk.history_feed_events DISABLE TRIGGER history_feed_events_immutable;

ALTER TABLE desk.history_records DROP CONSTRAINT history_records_sender_fk;
ALTER TABLE desk.history_records DROP CONSTRAINT history_records_receiver_fk;

-- 用户标识列扩展到 64 字符，容纳完整 openid。
ALTER TABLE desk.live_games ALTER COLUMN master_id TYPE varchar(64);
ALTER TABLE desk.live_members ALTER COLUMN user_id TYPE varchar(64);
ALTER TABLE desk.live_records ALTER COLUMN sender_id TYPE varchar(64);
ALTER TABLE desk.live_records ALTER COLUMN receiver_id TYPE varchar(64);
ALTER TABLE desk.history_games ALTER COLUMN master_id TYPE varchar(64);
ALTER TABLE desk.history_members ALTER COLUMN user_id TYPE varchar(64);
ALTER TABLE desk.history_records ALTER COLUMN sender_id TYPE varchar(64);
ALTER TABLE desk.history_records ALTER COLUMN receiver_id TYPE varchar(64);
ALTER TABLE desk.history_visibility ALTER COLUMN owner_user_id TYPE varchar(64);
ALTER TABLE desk.history_feed_events ALTER COLUMN user_id TYPE varchar(64);
ALTER TABLE desk.user_voice_clips ALTER COLUMN user_id TYPE varchar(64);
ALTER TABLE desk.outbox_messages ALTER COLUMN recipient_user_id TYPE varchar(64);

UPDATE desk.live_games g SET master_id = u.openid
FROM desk.users u WHERE u.id = g.master_id;
UPDATE desk.live_members m SET user_id = u.openid
FROM desk.users u WHERE u.id = m.user_id;
UPDATE desk.live_records r SET sender_id = u.openid
FROM desk.users u WHERE u.id = r.sender_id;
UPDATE desk.live_records r SET receiver_id = u.openid
FROM desk.users u WHERE u.id = r.receiver_id;

UPDATE desk.history_games g SET master_id = u.openid
FROM desk.users u WHERE u.id = g.master_id;
UPDATE desk.history_members m SET user_id = u.openid
FROM desk.users u WHERE u.id = m.user_id;
UPDATE desk.history_records r SET sender_id = u.openid
FROM desk.users u WHERE u.id = r.sender_id;
UPDATE desk.history_records r SET receiver_id = u.openid
FROM desk.users u WHERE u.id = r.receiver_id;
UPDATE desk.history_visibility v SET owner_user_id = u.openid
FROM desk.users u WHERE u.id = v.owner_user_id;
UPDATE desk.history_feed_events e SET user_id = u.openid
FROM desk.users u WHERE u.id = e.user_id;

UPDATE desk.user_voice_clips c SET user_id = u.openid
FROM desk.users u WHERE u.id = c.user_id;
UPDATE desk.outbox_messages o SET recipient_user_id = u.openid
FROM desk.users u WHERE u.id = o.recipient_user_id;

ALTER TABLE desk.history_records
  ADD CONSTRAINT history_records_sender_fk
  FOREIGN KEY (game_id, sender_id)
  REFERENCES desk.history_members (game_id, user_id) ON DELETE RESTRICT;
ALTER TABLE desk.history_records
  ADD CONSTRAINT history_records_receiver_fk
  FOREIGN KEY (game_id, receiver_id)
  REFERENCES desk.history_members (game_id, user_id) ON DELETE RESTRICT;

ALTER TABLE desk.history_games ENABLE TRIGGER history_games_immutable;
ALTER TABLE desk.history_members ENABLE TRIGGER history_members_immutable;
ALTER TABLE desk.history_records ENABLE TRIGGER history_records_immutable;
ALTER TABLE desk.history_feed_events ENABLE TRIGGER history_feed_events_immutable;
