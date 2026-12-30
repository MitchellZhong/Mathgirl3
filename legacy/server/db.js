'use strict';

const fs = require('fs');
const Database = require('better-sqlite3');

function openDatabase(file) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      uid           TEXT NOT NULL UNIQUE,            -- 对外展示的 8 位数字 ID，用于加好友
      email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
      nickname      TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS email_codes (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      email      TEXT NOT NULL COLLATE NOCASE,
      purpose    TEXT NOT NULL,                      -- register | reset
      code_hash  TEXT NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      used       INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_email_codes_lookup ON email_codes(email, purpose, created_at);

    CREATE TABLE IF NOT EXISTS friend_requests (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      from_user    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      to_user      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status       TEXT NOT NULL,                    -- pending | accepted | rejected
      created_at   INTEGER NOT NULL,
      responded_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests(to_user, status);
    CREATE INDEX IF NOT EXISTS idx_friend_requests_from ON friend_requests(from_user, status);

    CREATE TABLE IF NOT EXISTS friendships (
      user_a     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,  -- 始终 user_a < user_b
      user_b     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_a, user_b)
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      type        TEXT NOT NULL,                   -- dm | group
      name        TEXT,                            -- 群名（仅群聊）
      owner_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      dm_key      TEXT UNIQUE,                     -- 私聊的 "a:b" 唯一键
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversation_members (
      conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      joined_at       INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_members_user ON conversation_members(user_id);

    CREATE TABLE IF NOT EXISTS messages (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind            TEXT NOT NULL,               -- text | image
      content         TEXT NOT NULL,               -- 文本(markdown) 或 图片 URL
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, id);
  `);

  return db;
}

module.exports = { openDatabase };
