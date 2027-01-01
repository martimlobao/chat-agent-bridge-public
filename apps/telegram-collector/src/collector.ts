import { readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  type Decision,
  decide,
  describeError,
  type Logger,
  Outbox,
  type Runtime,
  Sender,
  SyncLoop,
  type WorkerClient,
} from '@bridge/collector-core'
import {
  AccountId,
  type CollectorSession,
  type DesiredAccount,
  type PairingRequest,
} from '@bridge/shared'
import { HistoryCursors } from './history'
import { usableAnswer } from './link'
import { MediaFetcher } from './media'
import { PollStore } from './polls'
import { AccountSession } from './session'
import { AccountStore, accountDirFor, deleteAccountDir, scanLinkedAccounts } from './store'

export type TelegramApp = { apiId: number; apiHash: string }

/**
 * Hosts every account's Telegram client and converges on the Worker's desired state.
 * Nothing here is configured per account: the sync response is the only input.
 */
export class Collector {
  private readonly sessions = new Map<AccountId, AccountSession>()
  /** Linked sessions on disk with no client running (only before the first reconcile). */
  private readonly idleLinked = new Set<AccountId>()
  private readonly outboxes = new Map<AccountId, Promise<Outbox>>()
  private readonly loop: SyncLoop
  private readonly media: MediaFetcher
  private readonly sender: Sender

  constructor(
    private readonly dataDir: string,
    private readonly app: TelegramApp,
    private readonly client: Pick<
      WorkerClient,
      'sync' | 'ingest' | 'putMedia' | 'createUpload' | 'putPart' | 'completeUpload' | 'abortUpload'
    >,
    private readonly log: Logger,
  ) {
    this.media = new MediaFetcher(client, log.child({ component: 'media' }))
    this.sender = new Sender(path.join(dataDir, 'sent'), log.child({ component: 'sender' }))
    this.loop = new SyncLoop((signal) => this.tick(signal), log)
  }

  async init() {
    for (const accountId of await scanLinkedAccounts(this.dataDir, this.log)) {
      this.idleLinked.add(accountId)
    }
    // Resume delivery of anything queued before the last shutdown.
    for (const name of await readdir(path.join(this.dataDir, 'outbox')).catch(() => [])) {
      const accountId = AccountId.safeParse(name)
      if (accountId.success) await this.outbox(accountId.data)
    }
    this.log.info({ linked: this.idleLinked.size }, 'collector initialised')
  }

  start() {
    this.loop.start()
  }

  healthy() {
    return this.loop.healthy()
  }

  /** Closes clients without logging out; queued events stay on disk for the next start. */
  async shutdown() {
    await this.loop.stop()
    this.media.stop()
    const sessions = [...this.sessions.values()]
    await Promise.all(sessions.map((session) => session.stop(false)))
    await Promise.all(sessions.map((session) => session.drained()))
    await Promise.all([...this.outboxes.values()].map(async (outbox) => (await outbox).stop()))
  }

  report(): CollectorSession[] {
    const reports = [...this.sessions.values()].map((session) => session.report())
    for (const accountId of this.idleLinked) {
      if (!this.sessions.has(accountId)) {
        reports.push({ accountId, state: 'connecting', qr: null, pairingCode: null, prompt: null })
      }
    }
    return reports
  }

  private async tick(signal: AbortSignal) {
    const outcomes = this.sender.takeOutcomes()
    const result = await this.client.sync(
      { sessions: this.report(), outcomes, mediaReports: this.media.reports() },
      signal,
    )
    if (!result.ok) this.sender.restore(outcomes)
    if (signal.aborted) return
    if (!result.ok) {
      this.log.warn({ status: result.status, reason: result.reason }, 'sync failed')
      return
    }
    const { accounts } = result.response
    this.answer(accounts)
    await this.reconcile(accounts)
    for (const { accountId, outgoing, mediaRequests = [] } of accounts) {
      const session = this.sessions.get(accountId)
      this.media.sync(accountId, mediaRequests, session?.openFile ?? null)
      // Not awaited: a slow send must not hold up syncing; its outcome goes with a later sync.
      if (outgoing.length > 0) void this.sender.dispatch(accountId, outgoing, session?.send ?? null)
    }
    await this.sender
      .prune()
      .catch((error: unknown) =>
        this.log.warn({ err: describeError(error) }, 'pruning sent markers failed'),
      )
  }

  /** Hands each answer to its login, judged against the login as it was before reconciling. */
  private answer(accounts: DesiredAccount[]) {
    for (const account of accounts) {
      const session = this.sessions.get(account.accountId)
      const running = session?.runtime
      const answer = usableAnswer(
        account.answer,
        session?.prompt ?? null,
        running?.kind === 'pairing' ? running.request : null,
        account.pairing,
      )
      if (session && answer) session.answer(answer)
    }
  }

  private async reconcile(accounts: DesiredAccount[]) {
    const desired = new Map(accounts.map((account) => [account.accountId, account]))
    const ids = new Set([
      ...desired.keys(),
      ...this.sessions.keys(),
      ...this.idleLinked,
      ...this.outboxes.keys(),
    ])
    for (const accountId of ids) {
      const session = this.sessions.get(accountId)
      const runtime: Runtime = session?.runtime ?? { kind: 'none' }
      const hasCredentials = session ? session.hasCredentials : this.idleLinked.has(accountId)
      const account = desired.get(accountId)
      const decision = decide({ hasCredentials, runtime, desired: account })
      if (decision === 'noop') continue
      // One account's failure must never stop the others from converging.
      await this.apply(accountId, decision, account?.pairing ?? null).catch((error: unknown) =>
        this.log.error({ accountId, decision, err: describeError(error) }, 'reconcile failed'),
      )
    }
  }

  private async apply(accountId: AccountId, decision: Decision, pairing: PairingRequest | null) {
    this.log.info({ accountId, decision }, 'reconciling')
    const dir = accountDirFor(this.dataDir, accountId)
    switch (decision) {
      case 'start-session':
        await this.startSession(accountId, null)
        return
      case 'start-pairing':
        if (pairing) await this.startSession(accountId, pairing)
        return
      case 'restart-pairing':
        await this.stopSession(accountId, false)
        await deleteAccountDir(dir)
        if (pairing) await this.startSession(accountId, pairing)
        return
      case 'logout':
        await this.stopSession(accountId, true)
        await deleteAccountDir(dir)
        return
      case 'discard':
        await this.stopSession(accountId, false)
        await deleteAccountDir(dir)
        return
      case 'remove':
        await this.remove(accountId)
        return
      case 'noop':
        return
    }
  }

  private async startSession(accountId: AccountId, pairing: PairingRequest | null) {
    const dir = accountDirFor(this.dataDir, accountId)
    const log = this.log.child({ accountId })
    const session: AccountSession = new AccountSession(
      {
        accountId,
        ...this.app,
        store: await AccountStore.open(dir, log),
        outbox: await this.outbox(accountId),
        polls: new PollStore(path.join(dir, 'polls')),
        cursors: await HistoryCursors.open(path.join(dir, 'history.json')),
        log: this.log,
        onLoggedOut: (loggedOut) => void this.forget(accountId, loggedOut),
      },
      pairing,
    )
    this.idleLinked.delete(accountId)
    this.sessions.set(accountId, session)
    session.start()
  }

  private async stopSession(accountId: AccountId, logout: boolean) {
    const session = this.sessions.get(accountId)
    this.sessions.delete(accountId)
    this.idleLinked.delete(accountId)
    this.media.forget(accountId)
    await session?.stop(logout)
  }

  /** Nothing kept for an account the Worker no longer has could ever be delivered. */
  private async remove(accountId: AccountId) {
    const session = this.sessions.get(accountId)
    await this.stopSession(accountId, false)
    await session?.drained()
    const outbox = this.outboxes.get(accountId)
    this.outboxes.delete(accountId)
    await outbox?.then(
      (opened) => opened.stop(),
      () => undefined,
    )
    await Promise.all([
      deleteAccountDir(accountDirFor(this.dataDir, accountId)),
      rm(this.outboxDir(accountId), { recursive: true, force: true }),
      this.sender.forget(accountId),
    ])
  }

  /** Telegram ended the authorization: a dead session would block linking again forever. */
  private async forget(accountId: AccountId, session: AccountSession) {
    if (this.sessions.get(accountId) !== session) return
    await this.stopSession(accountId, false)
    await deleteAccountDir(accountDirFor(this.dataDir, accountId)).catch((error: unknown) =>
      this.log.error({ accountId, err: describeError(error) }, 'deleting the session failed'),
    )
  }

  private outboxDir(accountId: AccountId) {
    return path.join(this.dataDir, 'outbox', accountId)
  }

  private outbox(accountId: AccountId): Promise<Outbox> {
    let outbox = this.outboxes.get(accountId)
    if (!outbox) {
      const log = this.log.child({ accountId })
      outbox = Outbox.open(
        this.outboxDir(accountId),
        (events, signal) => this.client.ingest(accountId, events, signal),
        log,
      ).then((opened) => {
        opened.start()
        return opened
      })
      // A failed open is retried on next use instead of being cached.
      outbox.catch(() => this.outboxes.delete(accountId))
      this.outboxes.set(accountId, outbox)
    }
    return outbox
  }
}
