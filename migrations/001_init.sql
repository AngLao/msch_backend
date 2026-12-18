CREATE SCHEMA IF NOT EXISTS desk;

CREATE TABLE IF NOT EXISTS desk.users (
  id varchar(32) PRIMARY KEY,
  openid varchar(128) NOT NULL UNIQUE,
  nickname varchar(32) NOT NULL,
  avatar_url text,
  province varchar(64),
  city varchar(64),
  is_disable_recover boolean NOT NULL DEFAULT false,
  deleted_at timestamptz,
  create_time timestamptz NOT NULL DEFAULT now(),
  update_time timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS desk.desks (
  id varchar(32) PRIMARY KEY,
  mode smallint NOT NULL DEFAULT 1,
  status smallint NOT NULL DEFAULT 1 CHECK (status IN (1, 2)),
  desk_name varchar(64) NOT NULL DEFAULT '未命名牌局',
  master_id varchar(32) NOT NULL,
  create_time timestamptz NOT NULL DEFAULT now(),
  end_time timestamptz,
  scores_at timestamptz NOT NULL DEFAULT now(),
  update_time timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_desks_status_create_time
  ON desk.desks (status, create_time DESC);

CREATE TABLE IF NOT EXISTS desk.desk_members (
  desk_id varchar(32) NOT NULL REFERENCES desk.desks (id) ON DELETE CASCADE,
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
  PRIMARY KEY (desk_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_desk_members_user
  ON desk.desk_members (user_id, left_at);

CREATE TABLE IF NOT EXISTS desk.score_records (
  id varchar(32) PRIMARY KEY,
  desk_id varchar(32) NOT NULL REFERENCES desk.desks (id) ON DELETE CASCADE,
  sender_id varchar(32) NOT NULL,
  receiver_id varchar(32) NOT NULL,
  score integer NOT NULL CHECK (score > 0),
  sbs integer NOT NULL,
  sas integer NOT NULL,
  rbs integer NOT NULL,
  ras integer NOT NULL,
  cause varchar(16) NOT NULL DEFAULT 'give' CHECK (cause IN ('give', 'refund', 'revoke')),
  op_id varchar(64),
  is_refunded boolean NOT NULL DEFAULT false,
  refund_at timestamptz,
  create_time timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_score_records_op
  ON desk.score_records (desk_id, sender_id, op_id)
  WHERE op_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_score_records_desk_time
  ON desk.score_records (desk_id, create_time, id);

CREATE INDEX IF NOT EXISTS idx_score_records_desk_actors
  ON desk.score_records (desk_id, sender_id, receiver_id);

CREATE TABLE IF NOT EXISTS desk.hidden_desks (
  user_id varchar(32) NOT NULL,
  desk_id varchar(32) NOT NULL,
  hidden_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, desk_id)
);
