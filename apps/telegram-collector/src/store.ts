import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { describeError, type Logger } from '@bridge/collector-core'
import { AccountId } from '@bridge/shared'
import bigInt from 'big-integer'
import { Api } from 'telegram'
import { StringSession } from 'telegram/sessions/index.js'
import { z } from 'zod'
import type { ChatRef } from './ids'

export const accountDirFor = (dataDir: string, accountId: AccountId) =>
  path.join(dataDir, 'accounts', accountId)

export const deleteAccountDir = (dir: string) => rm(dir, { recursive: true, force: true })

/** Creates `dir` inside a directory that must already exist. */
export async function mkdirIn(dir: string) {
  await mkdir(dir, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  })
}

/**
 * Writes a file so a crash leaves either the old or the new contents, never a torn file. Its
 * directory must exist: a write that outlives its deleted account fails instead of bringing the
 * account's directory back.
 */
export async function writeFileAtomic(file: string, contents: string) {
  const handle = await open(`${file}.tmp`, 'w', 0o600)
  try {
    await handle.writeFile(contents)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(`${file}.tmp`, file)
}

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export async function readJson<Schema extends z.ZodType>(
  file: string,
  schema: Schema,
): Promise<z.output<Schema> | null> {
  try {
    const parsed = schema.safeParse(JSON.parse(await readFile(file, 'utf8')))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

const Digits = z.string().regex(/^-?\d{1,20}$/)

// Lenient on purpose: a file written by a newer version (before a rollback) must still be read,
// or every account would be unlinked.
const SessionFile = z.object({
  /** GramJS's string session: the data center and the auth key. */
  session: z.string(),
  /** Set once a login completed; a pairing interrupted by a restart never is. */
  linked: z.boolean(),
})

/**
 * Access hashes, without which Telegram refuses to address a user or channel. GramJS only keeps
 * them in memory, so a restart could no longer send to a chat or download its files.
 */
const EntitiesFile = z.object({
  users: z.record(Digits, Digits),
  channels: z.record(Digits, z.object({ accessHash: Digits.nullable(), broadcast: z.boolean() })),
})
type Entities = z.output<typeof EntitiesFile>

/** The auth key is saved soon after it changes; access hashes pile up and are saved in bulk. */
const SESSION_SAVE_DELAY_MS = 2_000
const ENTITIES_SAVE_DELAY_MS = 30_000

/** Users and chats found anywhere in a GramJS object: an array of them, or a result holding some. */
export function entitiesIn(tlo: unknown): (Api.TypeUser | Api.TypeChat)[] {
  const isEntity = (value: unknown): value is Api.TypeUser | Api.TypeChat =>
    value instanceof Api.User ||
    value instanceof Api.UserEmpty ||
    value instanceof Api.Chat ||
    value instanceof Api.ChatForbidden ||
    value instanceof Api.ChatEmpty ||
    value instanceof Api.Channel ||
    value instanceof Api.ChannelForbidden
  if (Array.isArray(tlo)) return tlo.filter(isEntity)
  if (typeof tlo !== 'object' || tlo === null) return []
  const found: unknown[] = []
  for (const key of ['user', 'chat', 'channel'] as const) {
    if (key in tlo) found.push(Reflect.get(tlo, key))
  }
  for (const key of ['users', 'chats'] as const) {
    const list: unknown = key in tlo ? Reflect.get(tlo, key) : undefined
    if (Array.isArray(list)) found.push(...list)
  }
  return found.filter(isEntity)
}

/**
 * One account's GramJS session, kept under `DATA_DIR/accounts/<accountId>/`: the auth key in
 * `session.json` and the access hashes of every user and channel seen in `entities.json`. GramJS
 * hands every result and update to `processEntities`, which is where they are learnt.
 */
export class AccountStore extends StringSession {
  private linkedFlag: boolean
  private readonly entities: Entities
  private saveTimer: NodeJS.Timeout | null = null
  private saveAt = Infinity
  private sessionDirty = false
  private entitiesDirty = false
  private saving: Promise<void> = Promise.resolve()
  private closed = false
  /** Called with every batch of users and chats GramJS sees, for their names. */
  onEntities: (entities: (Api.TypeUser | Api.TypeChat)[]) => void = () => undefined

  private constructor(
    private readonly dir: string,
    session: z.output<typeof SessionFile> | null,
    entities: Entities | null,
    private readonly log: Logger,
  ) {
    super(session?.session ?? '')
    this.linkedFlag = session?.linked ?? false
    this.entities = entities ?? { users: {}, channels: {} }
  }

  static async open(dir: string, log: Logger) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const [session, entities] = await Promise.all([
      readJson(path.join(dir, 'session.json'), SessionFile),
      readJson(path.join(dir, 'entities.json'), EntitiesFile),
    ])
    return new AccountStore(dir, session, entities, log)
  }

  get linked() {
    return this.linkedFlag
  }

  async markLinked() {
    this.linkedFlag = true
    this.sessionDirty = true
    await this.flush()
  }

  // The auth key and data center change on connect and on a migration; both must survive.
  override setDC(dcId: number, serverAddress: string, port: number) {
    super.setDC(dcId, serverAddress, port)
    this.sessionChanged()
  }

  override get authKey() {
    return super.authKey
  }

  override set authKey(value) {
    super.authKey = value
    this.sessionChanged()
  }

  private sessionChanged() {
    this.sessionDirty = true
    this.scheduleSave(SESSION_SAVE_DELAY_MS)
  }

  override processEntities(tlo: unknown) {
    super.processEntities(tlo)
    const entities = entitiesIn(tlo)
    if (entities.length === 0) return
    let changed = false
    for (const entity of entities) changed = this.learn(entity) || changed
    if (changed) {
      this.entitiesDirty = true
      this.scheduleSave(ENTITIES_SAVE_DELAY_MS)
    }
    this.onEntities(entities)
  }

  isBroadcast(channelId: string) {
    return this.entities.channels[channelId]?.broadcast ?? false
  }

  /** The peer to address a chat with; null when its access hash was never seen. */
  inputPeer(chat: ChatRef): Api.TypeInputPeer | null {
    if (chat.kind === 'group') return new Api.InputPeerChat({ chatId: bigInt(chat.id) })
    if (chat.kind === 'user') {
      const accessHash = this.entities.users[chat.id]
      return accessHash === undefined
        ? null
        : new Api.InputPeerUser({ userId: bigInt(chat.id), accessHash: bigInt(accessHash) })
    }
    const channel = this.entities.channels[chat.id]
    return channel?.accessHash
      ? new Api.InputPeerChannel({
          channelId: bigInt(chat.id),
          accessHash: bigInt(channel.accessHash),
        })
      : null
  }

  inputChannel(channelId: string): Api.InputChannel | null {
    const accessHash = this.entities.channels[channelId]?.accessHash
    return accessHash
      ? new Api.InputChannel({ channelId: bigInt(channelId), accessHash: bigInt(accessHash) })
      : null
  }

  /** Writes whatever changed now; stops later writes once `close` was called. */
  async flush() {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    this.saveAt = Infinity
    this.saving = this.saving
      .then(() => this.write())
      .catch((error: unknown) => {
        this.log.error({ err: describeError(error) }, 'saving session failed')
      })
    await this.saving
  }

  /** Saves what is pending and stops saving; the directory may be deleted afterwards. */
  async closeStore() {
    await this.flush()
    this.closed = true
  }

  private learn(entity: Api.TypeUser | Api.TypeChat): boolean {
    // `min` objects carry an access hash that is only valid alongside the message they came with.
    if (entity instanceof Api.User && !entity.min && entity.accessHash) {
      const id = entity.id.toString()
      const accessHash = entity.accessHash.toString()
      if (this.entities.users[id] === accessHash) return false
      this.entities.users[id] = accessHash
      return true
    }
    if (entity instanceof Api.Channel || entity instanceof Api.ChannelForbidden) {
      const id = entity.id.toString()
      const known = this.entities.channels[id]
      const usable = entity instanceof Api.ChannelForbidden || !entity.min
      const accessHash =
        usable && entity.accessHash ? entity.accessHash.toString() : (known?.accessHash ?? null)
      const broadcast = entity.broadcast === true
      if (known?.accessHash === accessHash && known.broadcast === broadcast) return false
      this.entities.channels[id] = { accessHash, broadcast }
      return true
    }
    return false
  }

  /** Saves within `delayMs`, keeping an earlier save already planned. */
  private scheduleSave(delayMs: number) {
    if (this.closed) return
    const at = Date.now() + delayMs
    if (this.saveTimer && this.saveAt <= at) return
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveAt = at
    this.saveTimer = setTimeout(() => void this.flush(), delayMs)
    this.saveTimer.unref()
  }

  /** Writes only the files that changed. */
  private async write() {
    if (this.closed) return
    if (this.sessionDirty) {
      this.sessionDirty = false
      const session = { session: this.save(), linked: this.linkedFlag }
      await writeFileAtomic(path.join(this.dir, 'session.json'), JSON.stringify(session)).catch(
        (error: unknown) => {
          this.sessionDirty = true
          throw error
        },
      )
    }
    if (this.entitiesDirty) {
      this.entitiesDirty = false
      await writeFileAtomic(
        path.join(this.dir, 'entities.json'),
        JSON.stringify(this.entities),
      ).catch((error: unknown) => {
        this.entitiesDirty = true
        throw error
      })
    }
  }
}

/**
 * Accounts with a completed login on disk. A login interrupted by a restart can never complete
 * and is deleted; a session file that cannot be read is left alone (it may be from a newer
 * version) and its account is not started.
 */
export async function scanLinkedAccounts(dataDir: string, log: Logger): Promise<AccountId[]> {
  const root = path.join(dataDir, 'accounts')
  const linked: AccountId[] = []
  for (const name of await readdir(root).catch(() => [])) {
    const accountId = AccountId.safeParse(name)
    if (!accountId.success) {
      log.warn({ dir: name }, 'ignoring unexpected account directory')
      continue
    }
    const dir = accountDirFor(dataDir, accountId.data)
    const raw = await readFile(path.join(dir, 'session.json'), 'utf8').catch(() => null)
    const session = raw === null ? null : SessionFile.safeParse(parseJson(raw))
    if (session?.success && session.data.linked) linked.push(accountId.data)
    else if (session === null || session.success) await deleteAccountDir(dir)
    else log.warn({ accountId: accountId.data }, 'unreadable session file left as it is')
  }
  return linked
}
