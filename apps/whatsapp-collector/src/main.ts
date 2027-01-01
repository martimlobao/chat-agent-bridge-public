import {
  assertDataVolume,
  BaseConfig,
  createLogger,
  loadConfig,
  runService,
  WorkerClient,
} from '@bridge/collector-core'
import { Collector } from './collector'

const config = loadConfig(BaseConfig, process.env)
const log = createLogger(config.LOG_LEVEL)

// The images set NODE_ENV=production; a local run keeps its data wherever DATA_DIR points.
if (process.env.NODE_ENV === 'production') await assertDataVolume(config.DATA_DIR)

const client = new WorkerClient(config.WORKER_URL, config.COLLECTOR_TOKEN)
const collector = new Collector(config.DATA_DIR, client, log)
await collector.init()
collector.start()

runService(collector, config.PORT, log)
