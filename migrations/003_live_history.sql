-- Live 与 History 双领域骨架。本迁移只创建结构，不搬运旧业务数据。
-- 旧表的规范化、账本校验和 contentHash 由 Node 数据迁移脚本完成。

CREATE TABLE desk.live_games (
  id varchar(32) PRIMARY KEY,
  room_no smallint NOT NULL CHECK (room_no BETWEEN 1 AND 3),
  status smallint NOT NULL DEFAULT 1 CHECK (status IN (1, 2)),
  game_name varchar(64) NOT NULL,
  master_id varchar(32) NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  completion_seq bigint,
  create_time timestamptz NOT NULL DEFAULT now(),
  end_time timestamptz,
  CONSTRAINT live_games_end_state_check CHECK (
    (status = 1 AND completion_seq IS NULL AND end_time IS NULL)
    OR (status = 2 AND completion_seq IS NOT NULL AND end_time IS NOT NULL)
  )
);

CREATE UNIQUE INDEX uq_live_games_active_room
  ON desk.live_games (room_no)
  WHERE status = 1;

CREATE INDEX idx_live_games_status_time
  ON desk.live_games (status, create_time DESC, id DESC);

CREATE TABLE desk.live_members (
  game_id varchar(32) NOT NULL REFERENCES desk.live_games (id) ON DELETE CASCADE,
  user_id varchar(32) NOT NULL,
  name varchar(64) NOT NULL,
  avatar_url text,
  color varchar(16),
  total_score integer NOT NULL DEFAULT 0,
  is_onlooker boolean NOT NULL DEFAULT false,
  is_virtual boolean NOT NULL DEFAULT false,
  is_tai_ban boolean NOT NULL DEFAULT false,
  joined_at timestamptz NOT NULL DEFAULT now(),
  left_at timestamptz,
  left_reason varchar(16),
  PRIMARY KEY (game_id, user_id)
);

CREATE INDEX idx_live_members_user
  ON desk.live_members (user_id, left_at);

CREATE TABLE desk.live_records (
  id varchar(32) PRIMARY KEY,
  game_id varchar(32) NOT NULL REFERENCES desk.live_games (id) ON DELETE RESTRICT,
  sender_id varchar(32) NOT NULL,
  receiver_id varchar(32) NOT NULL,
  score integer NOT NULL CHECK (score > 0),
  sbs integer NOT NULL,
  sas integer NOT NULL,
  rbs integer NOT NULL,
  ras integer NOT NULL,
  op_id varchar(64),
  is_refunded boolean NOT NULL DEFAULT false,
  refunded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT live_records_refund_check CHECK (is_refunded = (refunded_at IS NOT NULL))
);

CREATE UNIQUE INDEX uq_live_records_op
  ON desk.live_records (game_id, sender_id, op_id)
  WHERE op_id IS NOT NULL;

CREATE INDEX idx_live_records_game_time
  ON desk.live_records (game_id, created_at ASC, id ASC);

CREATE TABLE desk.history_stream_state (
  id smallint PRIMARY KEY CHECK (id = 1),
  last_completion_seq bigint NOT NULL DEFAULT 0 CHECK (last_completion_seq >= 0),
  last_event_seq bigint NOT NULL DEFAULT 0 CHECK (last_event_seq >= 0)
);

INSERT INTO desk.history_stream_state (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE desk.history_games (
  game_id varchar(32) PRIMARY KEY,
  completion_seq bigint NOT NULL UNIQUE CHECK (completion_seq > 0),
  room_no smallint NOT NULL CHECK (room_no BETWEEN 1 AND 3),
  game_name varchar(64) NOT NULL,
  master_id varchar(32) NOT NULL,
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
  final_revision bigint NOT NULL CHECK (final_revision > 0),
  participant_count integer NOT NULL CHECK (participant_count >= 0),
  record_count integer NOT NULL CHECK (record_count >= 0),
  ended_at timestamptz NOT NULL,
  content_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_history_games_ended
  ON desk.history_games (ended_at DESC, completion_seq DESC);

CREATE INDEX idx_history_games_room_ended
  ON desk.history_games (room_no, ended_at DESC, completion_seq DESC);

CREATE TABLE desk.history_members (
  game_id varchar(32) NOT NULL REFERENCES desk.history_games (game_id) ON DELETE RESTRICT,
  user_id varchar(32) NOT NULL,
  name varchar(64) NOT NULL,
  avatar_url text,
  color varchar(16),
  final_score integer NOT NULL,
  is_participant boolean NOT NULL,
  is_onlooker boolean NOT NULL DEFAULT false,
  is_virtual boolean NOT NULL DEFAULT false,
  is_tai_ban boolean NOT NULL DEFAULT false,
  joined_at timestamptz NOT NULL,
  left_at timestamptz,
  left_reason varchar(16),
  PRIMARY KEY (game_id, user_id)
);

CREATE INDEX idx_history_members_user
  ON desk.history_members (user_id, game_id);

CREATE INDEX idx_history_members_participant_user
  ON desk.history_members (user_id, game_id)
  WHERE is_participant = true;

CREATE TABLE desk.history_records (
  game_id varchar(32) NOT NULL REFERENCES desk.history_games (game_id) ON DELETE RESTRICT,
  record_id varchar(64) NOT NULL,
  sender_id varchar(32) NOT NULL,
  receiver_id varchar(32) NOT NULL,
  score integer NOT NULL CHECK (score > 0),
  sbs integer NOT NULL,
  sas integer NOT NULL,
  rbs integer NOT NULL,
  ras integer NOT NULL,
  created_at timestamptz NOT NULL,
  is_refunded boolean NOT NULL DEFAULT false,
  refunded_at timestamptz,
  PRIMARY KEY (game_id, record_id),
  CONSTRAINT history_records_refund_check CHECK (is_refunded = (refunded_at IS NOT NULL)),
  CONSTRAINT history_records_sender_fk
    FOREIGN KEY (game_id, sender_id)
    REFERENCES desk.history_members (game_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT history_records_receiver_fk
    FOREIGN KEY (game_id, receiver_id)
    REFERENCES desk.history_members (game_id, user_id) ON DELETE RESTRICT
);

CREATE INDEX idx_history_records_game_order
  ON desk.history_records (game_id, created_at ASC, record_id ASC);

CREATE TABLE desk.history_visibility (
  owner_user_id varchar(32) NOT NULL,
  game_id varchar(32) NOT NULL REFERENCES desk.history_games (game_id) ON DELETE RESTRICT,
  visible boolean NOT NULL DEFAULT true,
  hidden_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, game_id)
);

CREATE INDEX idx_history_visibility_game
  ON desk.history_visibility (game_id);

CREATE TABLE desk.history_feed_events (
  event_seq bigint PRIMARY KEY,
  user_id varchar(32) NOT NULL,
  event_type varchar(32) NOT NULL
    CHECK (event_type IN ('game_completed', 'history_hidden', 'history_restored')),
  game_id varchar(32) NOT NULL REFERENCES desk.history_games (game_id) ON DELETE RESTRICT,
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
  payload jsonb NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_history_feed_game_completed
  ON desk.history_feed_events (user_id, game_id)
  WHERE event_type = 'game_completed';

CREATE INDEX idx_history_feed_user_seq
  ON desk.history_feed_events (user_id, event_seq ASC);

CREATE TABLE desk.outbox_messages (
  id bigserial PRIMARY KEY,
  topic varchar(64) NOT NULL,
  recipient_user_id varchar(64) NOT NULL,
  game_id varchar(64) NOT NULL,
  completion_seq bigint NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  delivered_at timestamptz,
  failed_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_outbox_claimable
  ON desk.outbox_messages (available_at, id)
  WHERE delivered_at IS NULL AND failed_at IS NULL;

CREATE INDEX idx_outbox_game
  ON desk.outbox_messages (game_id, recipient_user_id);

-- 历史事件序号必须由单行状态锁串行分配，状态行锁持续到事务结束。
CREATE FUNCTION desk.assign_history_event_seq()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  next_seq bigint;
BEGIN
  UPDATE desk.history_stream_state
  SET last_event_seq = last_event_seq + 1
  WHERE id = 1
  RETURNING last_event_seq INTO next_seq;

  IF next_seq IS NULL THEN
    RAISE EXCEPTION 'history_stream_state row is missing';
  END IF;

  NEW.event_seq := next_seq;
  RETURN NEW;
END;
$$;

CREATE TRIGGER history_feed_events_assign_seq
BEFORE INSERT ON desk.history_feed_events
FOR EACH ROW
EXECUTE FUNCTION desk.assign_history_event_seq();

CREATE FUNCTION desk.reject_history_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'history table is immutable: %', TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER history_games_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON desk.history_games
FOR EACH STATEMENT
EXECUTE FUNCTION desk.reject_history_mutation();

CREATE TRIGGER history_members_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON desk.history_members
FOR EACH STATEMENT
EXECUTE FUNCTION desk.reject_history_mutation();

CREATE TRIGGER history_records_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON desk.history_records
FOR EACH STATEMENT
EXECUTE FUNCTION desk.reject_history_mutation();

CREATE TRIGGER history_feed_events_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON desk.history_feed_events
FOR EACH STATEMENT
EXECUTE FUNCTION desk.reject_history_mutation();
