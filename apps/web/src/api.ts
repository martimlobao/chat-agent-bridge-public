import type { LinkAnswer } from '@bridge/shared'
import type { AppType } from '@bridge/worker'
import {
  type InfiniteData,
  keepPreviousData,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { DetailedError, hc, parseResponse } from 'hono/client'
import { useEffect, useState } from 'react'

// Every response type below is inferred from the Worker's routes.
const { api } = hc<AppType>(window.location.origin)

// hono/client inserts path params verbatim; ids can contain reserved characters.
const chatParam = (chatId: string) => ({ chatId: encodeURIComponent(chatId) })

const fetchMe = () => parseResponse(api.me.$get())
export type Me = Awaited<ReturnType<typeof fetchMe>>
export type LinkStatus = Me['link']

const fetchChats = (cursor: string | null) =>
  parseResponse(api.chats.$get({ query: cursor === null ? {} : { cursor } }))
type ChatsPage = Awaited<ReturnType<typeof fetchChats>>
export type ChatSummary = ChatsPage['chats'][number]

/** null = the latest page. */
export type ThreadPageParam = { before: string } | { after: string } | { around: string } | null

const fetchMessages = (chatId: string, page: ThreadPageParam, limit?: number) =>
  parseResponse(
    api.chats[':chatId'].messages.$get({
      param: chatParam(chatId),
      query: { ...page, ...(limit !== undefined && { limit: String(limit) }) },
    }),
  )
export type MessagesPage = Awaited<ReturnType<typeof fetchMessages>>
export type Message = MessagesPage['messages'][number]

const fetchSearch = (q: string) => parseResponse(api.search.$get({ query: { q } }))

const mediaParam = (chatId: string, messageId: string) => ({
  param: { ...chatParam(chatId), messageId: encodeURIComponent(messageId) },
})

export const mediaUrl = (chatId: string, messageId: string) =>
  api.media[':chatId'][':messageId'].$url(mediaParam(chatId, messageId)).toString()

const fetchMediaState = async (chatId: string, messageId: string) =>
  (
    await parseResponse(
      api.media[':chatId'][':messageId'].state.$get(mediaParam(chatId, messageId)),
    )
  ).media
export type Media = Awaited<ReturnType<typeof fetchMediaState>>

export const MCP_URL = `${window.location.origin}/mcp`
export const SIGN_OUT_URL = '/cdn-cgi/access/logout'

// ---------------------------------------------------------------------------
// Queries

const meKey = ['me'] as const

export const useMe = () =>
  useQuery({
    queryKey: meKey,
    queryFn: fetchMe,
    // Fast while something is about to change, relaxed otherwise.
    refetchInterval: (query) => {
      const status = query.state.data?.link.status
      return status === 'pairing' || status === 'reconnecting' ? 2_000 : 15_000
    },
  })

export const setLinkStatus = (queryClient: QueryClient, link: LinkStatus) =>
  queryClient.setQueryData(meKey, (me) => me && { ...me, link })

export const setSendEnabledCache = (queryClient: QueryClient, sendEnabled: boolean) =>
  queryClient.setQueryData(meKey, (me) => me && { ...me, sendEnabled })

type ChatsCursor = string | null

export const useChats = () =>
  useInfiniteQuery<ChatsPage, Error, InfiniteData<ChatsPage, ChatsCursor>, string[], ChatsCursor>({
    queryKey: ['chats'],
    queryFn: ({ pageParam }) => fetchChats(pageParam),
    initialPageParam: null,
    getNextPageParam: (page) => page.nextCursor,
    refetchInterval: 30_000,
  })

export const useSearchResults = (q: string) =>
  useQuery({
    queryKey: ['search', q],
    queryFn: () => fetchSearch(q),
    enabled: q.length >= 2,
    placeholderData: keepPreviousData,
  })

export const threadKey = (chatId: string, around: string | null) =>
  ['thread', chatId, around] as const

type Thread = InfiniteData<MessagesPage, ThreadPageParam>

export const useThread = (chatId: string, around: string | null) =>
  useInfiniteQuery<MessagesPage, Error, Thread, ReturnType<typeof threadKey>, ThreadPageParam>({
    queryKey: threadKey(chatId, around),
    queryFn: ({ pageParam }) => fetchMessages(chatId, pageParam),
    initialPageParam: around === null ? null : { around },
    getPreviousPageParam: (first) =>
      first.olderCursor ? { before: first.olderCursor } : undefined,
    getNextPageParam: (last) => (last.newerCursor ? { after: last.newerCursor } : undefined),
    // Pages are cursor windows; refetching them all would be wasteful. New
    // messages arrive through useThreadTail instead.
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: (count, error) => errorStatus(error) !== 404 && count < 2,
  })

const TAIL_LIMIT = 30

const isAfter = (a: Message, b: Message) =>
  a.sentAt > b.sentAt || (a.sentAt === b.sentAt && a.messageId > b.messageId)

/**
 * While `enabled`, polls the newest messages and merges them into the open
 * thread: appends anything after the last loaded message and refreshes edits,
 * deletions and reactions on loaded ones.
 *
 * The API has no cursor for "after the newest" (newerCursor is null at the
 * end), so this re-reads the latest page and compares positions.
 */
export function useThreadTail(chatId: string, around: string | null, enabled: boolean) {
  const queryClient = useQueryClient()
  const { data: latest } = useQuery({
    queryKey: ['thread-tail', chatId],
    queryFn: () => fetchMessages(chatId, null, TAIL_LIMIT),
    enabled,
    refetchInterval: 5_000,
  })
  useEffect(() => {
    if (!latest) return
    queryClient.setQueryData<Thread>(
      threadKey(chatId, around),
      (thread) => thread && mergeTail(thread, latest),
    )
  }, [queryClient, chatId, around, latest])
}

function mergeTail(thread: Thread, latest: MessagesPage) {
  const last = thread.pages.at(-1)?.messages.at(-1)
  if (!last) return thread
  const fresh = new Map(latest.messages.map((message) => [message.messageId, message]))
  const pages = thread.pages.map((page) => ({
    ...page,
    messages: page.messages.map((message) => fresh.get(message.messageId) ?? message),
  }))
  const newer = latest.messages.filter((message) => isAfter(message, last))
  if (newer.length === 0) return { ...thread, pages }
  // More arrived than one poll returns, leaving a gap: restart from the latest page.
  if (newer.length === latest.messages.length && latest.olderCursor !== null) {
    return { pages: [latest], pageParams: [null] }
  }
  // There is no cursor for this page; its param is never used because thread
  // queries are never refetched (staleTime: Infinity, no focus/reconnect refetch).
  return {
    pages: [...pages, { messages: newer, olderCursor: null, newerCursor: null }],
    pageParams: [...thread.pageParams, null],
  }
}

const MEDIA_POLL_MS = 1_500

const isFetching = (media: Media) =>
  media.availability === 'on_demand' &&
  (media.request?.status === 'pending' || media.request?.status === 'downloading')

/**
 * A file that is fetched on demand: `media` as the message has it until the user asks for the
 * file (or it was already on its way), then as polled while it is fetched.
 */
export function useOnDemandMedia(chatId: string, messageId: string, media: Media) {
  const queryClient = useQueryClient()
  const queryKey = ['media', chatId, messageId] as const
  // Started here, or by someone else (an agent's get_media, another tab) as the thread shows.
  const [started, setStarted] = useState(false)
  const { data } = useQuery({
    queryKey,
    queryFn: () => fetchMediaState(chatId, messageId),
    enabled: started || isFetching(media),
    refetchInterval: (query) =>
      query.state.data && !isFetching(query.state.data) ? false : MEDIA_POLL_MS,
  })
  const request = useMutation({
    mutationFn: async () =>
      (
        await parseResponse(
          api.media[':chatId'][':messageId'].request.$post(mediaParam(chatId, messageId)),
        )
      ).media,
    onSuccess: (fresh) => {
      queryClient.setQueryData(queryKey, fresh)
      setStarted(true)
    },
  })
  return { media: data ?? media, request }
}

// ---------------------------------------------------------------------------
// Mutations

export const requestPairing = (phone: string | null) =>
  parseResponse(api.link.pair.$post({ json: { phone } }))

export const answerPrompt = (answer: LinkAnswer) =>
  parseResponse(api.link.answer.$post({ json: answer }))

export const disconnect = () => parseResponse(api.link.disconnect.$post())

export const setSendEnabled = (enabled: boolean) =>
  parseResponse(api['send-enabled'].$put({ json: { enabled } }))

export const deleteArchive = () =>
  parseResponse(api.archive.$delete({ header: { 'x-confirm': 'DELETE' } }))

// ---------------------------------------------------------------------------
// Errors

export function errorStatus(error: unknown) {
  return error instanceof DetailedError && typeof error.statusCode === 'number'
    ? error.statusCode
    : null
}

/** A sentence for people, never a status code. */
export function errorMessage(error: unknown) {
  const status = errorStatus(error)
  if (status === null) {
    return 'Couldn’t reach the server. Check your connection, or reload the page to sign in again.'
  }
  if (status === 401 || status === 403) {
    return 'Your sign-in has expired or this account doesn’t have access. Reload the page to sign in again.'
  }
  if (status === 429) return 'Too many attempts in a short time. Wait a few minutes and try again.'
  if (status >= 500) return 'Something went wrong on the server. Try again in a moment.'
  return 'That didn’t work. Try again.'
}
