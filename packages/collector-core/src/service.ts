import { createServer } from 'node:http'
import { describeError, type Logger } from './log'

export type Service = {
  healthy: () => boolean
  /** Stops everything without logging any account out; queued work stays on disk. */
  shutdown: () => Promise<void>
}

/** Serves `GET /health` on `port` and shuts the service down cleanly on SIGTERM or SIGINT. */
export function runService(service: Service, port: number, log: Logger) {
  // A throw inside one account's client must not take every other account down.
  process.on('unhandledRejection', (error) =>
    log.error({ err: describeError(error) }, 'unhandled rejection'),
  )
  process.on('uncaughtException', (error) =>
    log.error({ err: describeError(error) }, 'uncaught exception'),
  )

  /** 503 when the sync loop stopped turning, so the host restarts a wedged process. */
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      const healthy = service.healthy()
      response.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: healthy }))
      return
    }
    response.writeHead(404).end()
  })
  server.listen(port, () => log.info({ port }, 'collector listening'))

  let shuttingDown = false
  async function shutdown(signal: string) {
    if (shuttingDown) return
    shuttingDown = true
    log.info({ signal }, 'shutting down')
    server.close()
    await service.shutdown()
    log.info('shutdown complete')
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}
