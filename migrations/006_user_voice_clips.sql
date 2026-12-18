CREATE TABLE IF NOT EXISTS desk.user_voice_clips (
  user_id varchar(32) NOT NULL,
  dialect varchar(16) NOT NULL,
  sanitized_name varchar(32) NOT NULL,
  name_hash varchar(64) NOT NULL,
  voice_version varchar(32) NOT NULL,
  status varchar(16) NOT NULL CHECK (status IN ('ready', 'failed')),
  path text NOT NULL,
  bytes integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, dialect)
);
