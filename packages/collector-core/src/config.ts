import { z } from 'zod'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

const WorkerUrl = z
  .url()
  .transform((raw) => new URL(raw))
  .refine(
    (url) =>
      url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)),
    'must be https (http is only allowed for localhost)',
  )
  .transform((url) => url.origin)

/** What every collector needs; a platform extends it with its own variables. */
export const BaseConfig = z.object({
  WORKER_URL: WorkerUrl,
  COLLECTOR_TOKEN: z.string().min(1),
  DATA_DIR: z.string().min(1).default('/data'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
})
export type BaseConfig = z.output<typeof BaseConfig>

export function loadConfig<Schema extends z.ZodType>(
  schema: Schema,
  env: NodeJS.ProcessEnv,
): z.output<Schema> {
  const parsed = schema.safeParse(env)
  if (parsed.success) return parsed.data
  // Only paths and messages: values can be secrets.
  const problems = parsed.error.issues.map((issue) => `  ${issue.path.join('.')}: ${issue.message}`)
  throw new Error(`Invalid collector configuration:\n${problems.join('\n')}`)
}
