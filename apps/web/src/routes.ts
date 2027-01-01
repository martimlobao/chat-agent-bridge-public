export const chatPath = (chatId: string, messageId?: string) =>
  `/chat/${encodeURIComponent(chatId)}${messageId === undefined ? '' : `?m=${encodeURIComponent(messageId)}`}`

export const searchPath = (q: string) => (q ? `/search?q=${encodeURIComponent(q)}` : '/search')

/**
 * wouter only applies decodeURI, which leaves reserved characters such as
 * "@" (%40) encoded; finish the job.
 */
export function decodeParam(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}
