import { applyD1Migrations } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'

const db = env.MIGRATION_DB

const search = async (term: string) =>
  (
    await db
      .prepare('SELECT rowid AS id FROM messages_fts WHERE messages_fts MATCH ? ORDER BY rowid')
      .bind(`"${term}"`)
      .all()
  ).results

it('upgrades a populated 0001 database: rows, stored images and search survive', async () => {
  const initial = env.TEST_MIGRATIONS.filter((migration) => migration.name.startsWith('0001'))
  expect(initial).toHaveLength(1)
  await applyD1Migrations(db, initial)

  const insert = db.prepare(
    `INSERT INTO messages (id, account_id, chat_id, message_id, sender_id, from_me, sent_at, type, body,
       quoted_message_id, edited_at, deleted_at, media_key, media_mime, media_size)
     VALUES (?, 'acct', 'chat', ?, 'me', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  await db.batch([
    insert.bind(1, 'text', 100, 'text', 'hello migration world', null, 150, null, null, null, null),
    insert.bind(
      2,
      'photo',
      200,
      'image',
      'sunset caption',
      'text',
      null,
      null,
      'media/acct/k',
      'image/png',
      12,
    ),
    insert.bind(3, 'clip', 300, 'video', null, null, null, null, null, null, null),
    insert.bind(4, 'gone', 400, 'text', null, null, null, 450, null, null, null),
    db.prepare(
      "INSERT INTO reactions (account_id, chat_id, message_id, reactor_id, emoji) VALUES ('acct', 'chat', 'text', 'me', 'x')",
    ),
  ])

  await applyD1Migrations(db, env.TEST_MIGRATIONS)

  const rows = (
    await db
      .prepare(
        `SELECT id, message_id, type, body, quoted_message_id, edited_at, deleted_at,
           media_kind, media_mime, media_size, media_key, details
         FROM messages ORDER BY id`,
      )
      .all()
  ).results
  expect(rows).toEqual([
    expect.objectContaining({
      id: 1,
      message_id: 'text',
      body: 'hello migration world',
      edited_at: 150,
      media_kind: null,
    }),
    expect.objectContaining({
      id: 2,
      body: 'sunset caption',
      quoted_message_id: 'text',
      media_kind: 'image',
      media_mime: 'image/png',
      media_size: 12,
      media_key: 'media/acct/k',
    }),
    expect.objectContaining({ id: 3, type: 'video', media_kind: null, media_key: null }),
    expect.objectContaining({ id: 4, deleted_at: 450, details: null }),
  ])
  expect(await db.prepare('SELECT count(*) AS n FROM reactions').first('n')).toBe(1)
  expect(await db.prepare('SELECT count(*) AS n FROM pending_changes').first('n')).toBe(0)

  // The old index still matches, and the recreated triggers keep it in sync.
  expect(await search('migration')).toEqual([{ id: 1 }])
  await db.batch([
    db.prepare("UPDATE messages SET body = 'edited words' WHERE id = 1"),
    db.prepare(
      `INSERT INTO messages (id, account_id, chat_id, message_id, sender_id, from_me, sent_at, type, body)
       VALUES (5, 'acct', 'chat', 'new', 'me', 1, 500, 'event', 'party migration')`,
    ),
    db.prepare('DELETE FROM messages WHERE id = 2'),
  ])
  expect(await search('migration')).toEqual([{ id: 5 }])
  expect(await search('edited')).toEqual([{ id: 1 }])
  expect(await search('sunset')).toEqual([])

  const plan = await db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT * FROM messages WHERE account_id = 'a' AND chat_id = 'c' ORDER BY sent_at",
    )
    .all()
  expect(JSON.stringify(plan.results)).toContain('messages_by_chat_time')
})
