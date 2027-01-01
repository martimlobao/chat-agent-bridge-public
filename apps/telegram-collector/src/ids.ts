import { Api } from 'telegram'

// Telegram's ids are int64s. They are kept as decimal strings everywhere here, so nothing ever
// passes through a lossy JS number.

/**
 * An archived chat: a private chat, a basic group, or a supergroup. Broadcast channels are never
 * archived, so they have no chat id.
 */
export type ChatRef =
  | { kind: 'user'; id: string }
  | { kind: 'group'; id: string }
  | { kind: 'supergroup'; id: string }

export const chatIdOf = (chat: ChatRef) => `${chat.kind}:${chat.id}`

const CHAT_ID = /^(user|group|supergroup):([1-9]\d{0,19})$/

export function parseChatId(chatId: string): ChatRef | null {
  const match = CHAT_ID.exec(chatId)
  if (!match?.[1] || !match[2]) return null
  const kind = match[1]
  if (kind !== 'user' && kind !== 'group' && kind !== 'supergroup') return null
  return { kind, id: match[2] }
}

/** Message ids are positive int32s, sent as decimal strings. */
export function parseMessageId(messageId: string): number | null {
  if (!/^[1-9]\d{0,9}$/.test(messageId)) return null
  const id = Number(messageId)
  return id <= 0x7fff_ffff ? id : null
}

/** What the collector knows about the peers it has seen. */
export type Peers = {
  /** The account's own user id. */
  selfId: string
  /** Whether a channel is a broadcast channel rather than a supergroup; false when unknown. */
  isBroadcast: (channelId: string) => boolean
}

/** The archived chat a peer is, or null for a broadcast channel. */
export function chatOfPeer(peer: Api.TypePeer, peers: Peers): ChatRef | null {
  if (peer instanceof Api.PeerUser) return { kind: 'user', id: peer.userId.toString() }
  if (peer instanceof Api.PeerChat) return { kind: 'group', id: peer.chatId.toString() }
  const id = peer.channelId.toString()
  return peers.isBroadcast(id) ? null : { kind: 'supergroup', id }
}

/**
 * Who a peer is as a sender, reactor or voter: `"me"` for the account itself. A broadcast channel
 * can post into a supergroup (a linked channel, or someone posting as their channel); it gets a
 * `channel:` id so its name can still be shown.
 */
export function actorOfPeer(peer: Api.TypePeer, peers: Peers): string {
  if (peer instanceof Api.PeerUser) {
    const id = peer.userId.toString()
    return id === peers.selfId ? 'me' : `user:${id}`
  }
  if (peer instanceof Api.PeerChat) return `group:${peer.chatId.toString()}`
  const id = peer.channelId.toString()
  return peers.isBroadcast(id) ? `channel:${id}` : `supergroup:${id}`
}
