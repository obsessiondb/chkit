import { Sync } from '@chkit/plugin-sync/effect'
import { Context, Layer } from 'effect'

class Origin extends Context.Service<Origin, string>()('demo/Origin') {}
const base = 'https://fixture.invalid'
const layer = Layer.succeed(Origin, base)

Sync.definePipeline({ id: 'bound', layer, streams: _author => [] })
Sync.definePipeline({ id: 'noarg', layer: Layer.succeed(Origin, base), streams: () => [] })
Sync.definePipeline({ id: 'inline', layer: Layer.succeed(Origin, base), streams: _author => [] })
