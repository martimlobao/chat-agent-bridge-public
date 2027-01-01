import { createExecutionContext } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import type {
  CollectorSession,
  IngestEvent,
  MediaInfo,
  MediaReport,
  OutgoingOutcome,
  Platform,
} from '@bridge/shared'
import type { ExecutionContext as HonoExecutionContext } from 'hono'
import { hc } from 'hono/client'
import { z } from 'zod'
import worker, { type AppType } from '../src/index'

export const APP_ORIGIN = 'https://app.test'
const COLLECTOR_TOKEN = 'test-collector-token'

type Access = { aud: string; email: string } | null

function executionContext(access: Access): HonoExecutionContext {
  const base = createExecutionContext()
  return {
    waitUntil: (promise) => base.waitUntil(promise),
    passThroughOnException: () => base.passThroughOnException(),
    props: base.props,
    ...(access && {
      access: { aud: access.aud, getIdentity: async () => ({ email: access.email }) },
    }),
  }
}

/** wrangler.jsonc deploys WhatsApp; `platform` serves the request as another deployment would. */
export const send = (request: Request, access: Access = null, platform: Platform = 'whatsapp') =>
  worker.fetch(request, { ...env, PLATFORM: platform }, executionContext(access))

/** Typed API client for a signed-in user, with the app's Origin like a browser. */
export const userClient = (email: string, platform?: Platform) =>
  hc<AppType>(APP_ORIGIN, {
    headers: { origin: APP_ORIGIN },
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      send(new Request(input, init), { aud: 'test-aud', email }, platform),
  }).api

export async function signIn(email: string) {
  const response = await userClient(email).me.$get()
  if (!response.ok) throw new Error(`sign-in failed: ${response.status}`)
  return response.json()
}

export const collectorRequest = (
  path: string,
  init: RequestInit & { token?: string | null } = {},
  platform?: Platform,
) => {
  const { token = COLLECTOR_TOKEN, ...rest } = init
  const headers = new Headers(rest.headers)
  if (token !== null) headers.set('authorization', `Bearer ${token}`)
  return send(
    new Request(`https://worker.test/collector${path}`, { ...rest, headers }),
    null,
    platform,
  )
}

export const postJson = (path: string, body: unknown, platform?: Platform) =>
  collectorRequest(
    path,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    platform,
  )

export async function ingest(accountId: string, events: IngestEvent[], platform?: Platform) {
  const response = await postJson('/ingest', { accountId, events }, platform)
  if (!response.ok) throw new Error(`ingest failed: ${response.status} ${await response.text()}`)
}

export const sync = (
  sessions: CollectorSession[],
  outcomes: OutgoingOutcome[] = [],
  mediaReports: MediaReport[] = [],
  platform?: Platform,
) => postJson('/sync', { sessions, outcomes, mediaReports }, platform)

export const message = (
  overrides: Partial<Extract<IngestEvent, { kind: 'message' }>> &
    Pick<Extract<IngestEvent, { kind: 'message' }>, 'chatId' | 'messageId'>,
): IngestEvent => ({
  kind: 'message',
  senderId: '447700900201@s.whatsapp.net',
  fromMe: false,
  sentAt: 1_700_000_000,
  type: 'text',
  text: null,
  quotedMessageId: null,
  senderName: null,
  media: null,
  details: null,
  ...overrides,
})

/** Declared metadata with only the fields every kind has. */
export const declared = (mime: string, size: number | null = null): MediaInfo => ({
  mime,
  size,
  fileName: null,
  width: null,
  height: null,
  durationSeconds: null,
  voiceNote: null,
  thumbnail: null,
})

export async function mcp(email: string, method: string, params?: unknown, platform?: Platform) {
  const response = await send(
    new Request('https://worker.test/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    { aud: 'test-aud', email },
    platform,
  )
  const reply: unknown = await response.json()
  return reply
}

const RpcReply = z.object({
  result: z
    .object({
      content: z.array(
        z.object({
          type: z.string(),
          text: z.string().optional(),
          mimeType: z.string().optional(),
          data: z.string().optional(),
          uri: z.string().optional(),
          name: z.string().optional(),
          size: z.number().optional(),
        }),
      ),
      isError: z.boolean(),
    })
    .optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
})

export const mcpCall = async (
  email: string,
  name: string,
  args: Record<string, unknown>,
  platform?: Platform,
) => RpcReply.parse(await mcp(email, 'tools/call', { name, arguments: args }, platform))

/** Calls a tool and parses its JSON text payload. */
export async function mcpTool(email: string, name: string, args: Record<string, unknown>) {
  const reply = await mcpCall(email, name, args)
  const text = reply.result?.content[0]?.text
  const data: unknown = text === undefined || reply.result?.isError ? undefined : JSON.parse(text)
  return { reply, data }
}

export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

export const uploadMedia = (
  accountId: string,
  chatId: string,
  messageId: string,
  bytes: Uint8Array,
  contentLength = bytes.byteLength,
) =>
  collectorRequest(
    `/media/${accountId}/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}`,
    { method: 'PUT', headers: { 'content-length': String(contentLength) }, body: bytes },
  )
