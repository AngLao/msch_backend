-- 陌上茶话单基线数据库结构。
-- 本文件是唯一 DDL 真相；使用 scripts/db.ts init/reset/check 应用，不再维护顺序迁移链。

CREATE SCHEMA desk;

CREATE TABLE desk.users (
  id varchar(32) PRIMARY KEY,
  openid varchar(128) NOT NULL,
  nickname varchar(32) NOT NULL,
  avatar_url text,
  role varchar(16) NOT NULL DEFAULT 'user'
    CHECK (role IN ('user', 'admin', 'boss')),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_users_active_openid
  ON desk.users (openid)
  WHERE deleted_at IS NULL;

-- 台板是普通用户（role='user'），使用固定内部 ID；不是特殊身份。
INSERT INTO desk.users (id, openid, nickname, role, created_at)
VALUES ('000000000000000000000001', 'system:taiban', '台板', 'user', '2000-01-01T00:00:00.000Z');

CREATE TABLE desk.rooms (
  room_no smallint PRIMARY KEY CHECK (room_no > 0),
  label varchar(32) NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO desk.rooms (room_no, label)
VALUES
  (1, '大房'),
  (2, '小房'),
  (3, '四楼');

CREATE TABLE desk.sessions (
  id varchar(32) PRIMARY KEY,
  room_no smallint NOT NULL REFERENCES desk.rooms (room_no) ON DELETE RESTRICT,
  status smallint NOT NULL DEFAULT 1 CHECK (status IN (1, 2)),
  name varchar(64) NOT NULL,
  master_id varchar(32) NOT NULL REFERENCES desk.users (id) ON DELETE RESTRICT,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  completion_seq bigint UNIQUE CHECK (completion_seq > 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  CONSTRAINT sessions_end_state_check CHECK (
    (status = 1 AND ended_at IS NULL AND completion_seq IS NULL)
    OR (status = 2 AND ended_at IS NOT NULL AND completion_seq IS NOT NULL)
  )
);

CREATE UNIQUE INDEX uq_sessions_active_room
  ON desk.sessions (room_no)
  WHERE status = 1;

CREATE INDEX idx_sessions_history
  ON desk.sessions (ended_at DESC, completion_seq DESC)
  WHERE status = 2;

CREATE INDEX idx_sessions_room_started
  ON desk.sessions (room_no, started_at DESC, id DESC);

CREATE TABLE desk.session_members (
  id varchar(32) PRIMARY KEY,
  session_id varchar(32) NOT NULL REFERENCES desk.sessions (id) ON DELETE RESTRICT,
  user_id varchar(32) REFERENCES desk.users (id) ON DELETE RESTRICT,
  kind varchar(16) NOT NULL
    CHECK (kind IN ('player', 'onlooker', 'virtual')),
  state varchar(16) NOT NULL DEFAULT 'active'
    CHECK (state IN ('active', 'left', 'kicked')),
  name varchar(64) NOT NULL,
  avatar_url text,
  color varchar(16),
  joined_at timestamptz NOT NULL DEFAULT now(),
  left_at timestamptz,
  CONSTRAINT session_members_left_state_check CHECK (
    (state = 'active' AND left_at IS NULL)
    OR (state <> 'active' AND left_at IS NOT NULL)
  ),
  CONSTRAINT session_members_user_kind_check CHECK (
    (kind IN ('player', 'onlooker') AND user_id IS NOT NULL)
    OR (kind = 'virtual' AND user_id IS NULL)
  ),
  UNIQUE (session_id, id)
);

CREATE UNIQUE INDEX uq_session_members_active_user
  ON desk.session_members (session_id, user_id)
  WHERE state = 'active' AND user_id IS NOT NULL;

CREATE INDEX idx_session_members_user
  ON desk.session_members (user_id, session_id);

CREATE INDEX idx_session_members_session_order
  ON desk.session_members (session_id, kind, joined_at ASC, id ASC);

CREATE TABLE desk.score_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id varchar(32) NOT NULL,
  kind varchar(16) NOT NULL CHECK (kind IN ('give', 'refund')),
  from_member_id varchar(32) NOT NULL,
  to_member_id varchar(32) NOT NULL,
  amount integer NOT NULL CHECK (amount > 0),
  refund_of bigint,
  actor_user_id varchar(32) NOT NULL REFERENCES desk.users (id) ON DELETE RESTRICT,
  op_id varchar(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT score_events_distinct_members_check CHECK (from_member_id <> to_member_id),
  CONSTRAINT score_events_refund_check CHECK (
    (kind = 'refund' AND refund_of IS NOT NULL)
    OR (kind = 'give' AND refund_of IS NULL)
  ),
  CONSTRAINT score_events_op_unique UNIQUE (session_id, actor_user_id, op_id),
  CONSTRAINT score_events_refund_unique UNIQUE (refund_of),
  CONSTRAINT score_events_session_unique UNIQUE (id, session_id),
  CONSTRAINT score_events_from_member_fk
    FOREIGN KEY (session_id, from_member_id)
    REFERENCES desk.session_members (session_id, id) ON DELETE RESTRICT,
  CONSTRAINT score_events_to_member_fk
    FOREIGN KEY (session_id, to_member_id)
    REFERENCES desk.session_members (session_id, id) ON DELETE RESTRICT,
  CONSTRAINT score_events_refund_fk
    FOREIGN KEY (refund_of, session_id)
    REFERENCES desk.score_events (id, session_id) ON DELETE RESTRICT
);

CREATE INDEX idx_score_events_session_order
  ON desk.score_events (session_id, id ASC);

CREATE TABLE desk.session_stream_state (
  id smallint PRIMARY KEY CHECK (id = 1),
  last_completion_seq bigint NOT NULL DEFAULT 0 CHECK (last_completion_seq >= 0),
  last_event_seq bigint NOT NULL DEFAULT 0 CHECK (last_event_seq >= 0)
);

INSERT INTO desk.session_stream_state (id) VALUES (1);

CREATE TABLE desk.session_feed_events (
  event_seq bigint PRIMARY KEY,
  user_id varchar(64) NOT NULL,
  event_type varchar(32) NOT NULL
    CHECK (event_type IN ('game_completed', 'history_hidden', 'history_restored')),
  session_id varchar(32) NOT NULL REFERENCES desk.sessions (id) ON DELETE RESTRICT,
  schema_version integer NOT NULL CHECK (schema_version > 0),
  payload jsonb NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_session_feed_game_completed
  ON desk.session_feed_events (user_id, session_id)
  WHERE event_type = 'game_completed';

CREATE INDEX idx_session_feed_user_seq
  ON desk.session_feed_events (user_id, event_seq ASC);

CREATE INDEX idx_session_feed_session
  ON desk.session_feed_events (session_id);

CREATE TABLE desk.session_visibility (
  owner_user_id varchar(64) NOT NULL,
  session_id varchar(32) NOT NULL REFERENCES desk.sessions (id) ON DELETE RESTRICT,
  visible boolean NOT NULL DEFAULT true,
  hidden_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, session_id)
);

CREATE INDEX idx_session_visibility_session
  ON desk.session_visibility (session_id);

CREATE TABLE desk.outbox_messages (
  id bigserial PRIMARY KEY,
  topic varchar(64) NOT NULL,
  recipient_user_id varchar(64) NOT NULL,
  session_id varchar(64) NOT NULL,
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

CREATE INDEX idx_outbox_session
  ON desk.outbox_messages (session_id, recipient_user_id);

CREATE TABLE desk.user_voice_clips (
  user_id varchar(32) NOT NULL,
  dialect varchar(16) NOT NULL,
  voice_variant varchar(16) NOT NULL,
  kind varchar(16) NOT NULL CHECK (kind IN ('give', 'receive')),
  sanitized_name varchar(32) NOT NULL,
  name_hash varchar(64) NOT NULL,
  voice_version varchar(32) NOT NULL,
  status varchar(16) NOT NULL CHECK (status IN ('ready', 'failed')),
  path text NOT NULL,
  bytes integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, dialect, voice_variant, kind)
);

-- 全局分值片段：每个方言/音色方案缓存 1–99 分整句（如「12分」）。
CREATE TABLE desk.voice_score_clips (
  dialect varchar(16) NOT NULL,
  voice_variant varchar(16) NOT NULL,
  score smallint NOT NULL CHECK (score BETWEEN 1 AND 99),
  voice_version varchar(32) NOT NULL,
  status varchar(16) NOT NULL CHECK (status IN ('ready', 'failed')),
  path text NOT NULL,
  bytes integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (dialect, voice_variant, score)
);

CREATE TABLE desk.admin_audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor varchar(64) NOT NULL,
  action varchar(32) NOT NULL CHECK (action IN ('update')),
  table_name varchar(64) NOT NULL,
  row_key jsonb NOT NULL,
  changed_columns text[] NOT NULL,
  outcome varchar(16) NOT NULL CHECK (outcome IN ('success'))
);

CREATE INDEX idx_admin_audit_log_occurred
  ON desk.admin_audit_log (occurred_at DESC, id DESC);

CREATE TABLE desk.schema_meta (
  id smallint PRIMARY KEY CHECK (id = 1),
  version integer NOT NULL,
  checksum char(64) NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION desk.assign_session_event_seq()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  next_seq bigint;
BEGIN
  UPDATE desk.session_stream_state
  SET last_event_seq = last_event_seq + 1
  WHERE id = 1
  RETURNING last_event_seq INTO next_seq;

  IF next_seq IS NULL THEN
    RAISE EXCEPTION 'session_stream_state row is missing';
  END IF;

  NEW.event_seq := next_seq;
  RETURN NEW;
END;
$$;

CREATE TRIGGER session_feed_events_assign_seq
BEFORE INSERT ON desk.session_feed_events
FOR EACH ROW
EXECUTE FUNCTION desk.assign_session_event_seq();

CREATE FUNCTION desk.reject_immutable_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'database object is immutable: %', TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER session_feed_events_immutable
BEFORE UPDATE OR DELETE ON desk.session_feed_events
FOR EACH STATEMENT
EXECUTE FUNCTION desk.reject_immutable_mutation();

CREATE TRIGGER session_feed_events_truncate_immutable
BEFORE TRUNCATE ON desk.session_feed_events
FOR EACH STATEMENT
EXECUTE FUNCTION desk.reject_immutable_mutation();

CREATE FUNCTION desk.guard_session_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 2 THEN
      RAISE EXCEPTION 'ended session is immutable: %', OLD.id
        USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status = 2 THEN
    RAISE EXCEPTION 'ended session is immutable: %', OLD.id
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sessions_guard_mutation
BEFORE UPDATE OR DELETE ON desk.sessions
FOR EACH ROW
EXECUTE FUNCTION desk.guard_session_mutation();

CREATE TRIGGER sessions_truncate_immutable
BEFORE TRUNCATE ON desk.sessions
FOR EACH STATEMENT
EXECUTE FUNCTION desk.reject_immutable_mutation();

CREATE FUNCTION desk.guard_session_member_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  target_session_id varchar(32);
BEGIN
  IF TG_OP = 'INSERT' THEN
    target_session_id := NEW.session_id;
  ELSIF TG_OP = 'DELETE' THEN
    target_session_id := OLD.session_id;
  ELSE
    target_session_id := OLD.session_id;
    IF NEW.session_id <> OLD.session_id THEN
      RAISE EXCEPTION 'session member cannot be moved between sessions'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM desk.sessions
    WHERE id = target_session_id AND status = 2
  ) THEN
    RAISE EXCEPTION 'session member is immutable after session end: %', target_session_id
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER session_members_guard_mutation
BEFORE INSERT OR UPDATE OR DELETE ON desk.session_members
FOR EACH ROW
EXECUTE FUNCTION desk.guard_session_member_mutation();

CREATE TRIGGER session_members_truncate_immutable
BEFORE TRUNCATE ON desk.session_members
FOR EACH STATEMENT
EXECUTE FUNCTION desk.reject_immutable_mutation();

CREATE FUNCTION desk.guard_score_event_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  original desk.score_events%ROWTYPE;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM desk.sessions
    WHERE id = NEW.session_id AND status = 1
  ) THEN
    RAISE EXCEPTION 'cannot append score event to a missing or ended session: %', NEW.session_id
      USING ERRCODE = '55000';
  END IF;

  IF NEW.kind = 'refund' THEN
    SELECT * INTO original
    FROM desk.score_events
    WHERE id = NEW.refund_of;

    IF original.id IS NULL THEN
      RAISE EXCEPTION 'refund_of event does not exist: %', NEW.refund_of
        USING ERRCODE = '55000';
    END IF;
    IF original.session_id <> NEW.session_id OR original.kind <> 'give' THEN
      RAISE EXCEPTION 'refund must reference a give event in the same session'
        USING ERRCODE = '55000';
    END IF;
    IF original.from_member_id <> NEW.to_member_id
       OR original.to_member_id <> NEW.from_member_id
       OR original.amount <> NEW.amount THEN
      RAISE EXCEPTION 'refund must reverse the original give event'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER score_events_insert_guard
BEFORE INSERT ON desk.score_events
FOR EACH ROW
EXECUTE FUNCTION desk.guard_score_event_insert();

CREATE TRIGGER score_events_immutable
BEFORE UPDATE OR DELETE ON desk.score_events
FOR EACH STATEMENT
EXECUTE FUNCTION desk.reject_immutable_mutation();

CREATE TRIGGER score_events_truncate_immutable
BEFORE TRUNCATE ON desk.score_events
FOR EACH STATEMENT
EXECUTE FUNCTION desk.reject_immutable_mutation();
