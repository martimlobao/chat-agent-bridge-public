import path from 'node:path'
import { EntityId } from '@bridge/shared'
import { z } from 'zod'
import { mkdirIn, readJson, writeFileAtomic } from './store'

/**
 * What a poll's later updates need: Telegram's `updateMessagePoll` names only the poll, so the
 * message it belongs to is remembered here, with its options in order (votes name an option by
 * its bytes) and the voters last recorded, so a voter who retracts can be cleared.
 */
const PollRecord = z.strictObject({
  chatId: EntityId,
  messageId: EntityId,
  /** Base64 option bytes, in display order. */
  options: z.array(z.string()),
  publicVoters: z.boolean(),
  voters: z.array(EntityId),
})
export type PollRecord = z.infer<typeof PollRecord>

/** One file per poll under `dir`, named after the poll id. */
export class PollStore {
  constructor(private readonly dir: string) {}

  private file(pollId: string) {
    if (!/^-?\d{1,20}$/.test(pollId)) throw new Error('invalid poll id')
    return path.join(this.dir, `${pollId}.json`)
  }

  load(pollId: string) {
    return readJson(this.file(pollId), PollRecord)
  }

  async save(pollId: string, record: PollRecord) {
    await mkdirIn(this.dir)
    await writeFileAtomic(this.file(pollId), JSON.stringify(record))
  }
}
