import { Sync } from '@chkit/plugin-sync/effect'

import { Attio } from './client.js'
import { attioConfig, type AttioReaderConfig } from './config.js'
import { attioObjectsRaw, readObjects } from './sources/objects.js'
import { attioObjectAttributesRaw, readObjectAttributes } from './sources/object-attributes.js'
import { attioRecordsRaw, readRecords } from './sources/records.js'
import { attioListsRaw, readLists } from './sources/lists.js'
import { attioListAttributesRaw, readListAttributes } from './sources/list-attributes.js'
import { attioEntriesRaw, readEntries } from './sources/entries.js'
import { attioNotesRaw, readNotes } from './sources/notes.js'
import { attioTasksRaw, readTasks } from './sources/tasks.js'
import { attioMembersRaw, readMembers } from './sources/members.js'

const streamOptions = { batchSize: 500 }

// One records stream per object type; no reader traverses other objects.
// Keep schema exports when removing streams to retain existing stored data.
export function createAttioPipeline(config: AttioReaderConfig = attioConfig) {
  const source = { ...config, objects: [...config.objects], lists: [...config.lists] }
  return Sync.definePipeline({
    id: source.sourceId,
    tags: ['provider:attio'],
    maxStreams: 1,
    maxFetches: 1,
    maxLoads: 1,
    layer: Attio.layer(source),
    streams: ({ defineStream }) => [
      defineStream({ ...streamOptions, id: `${source.sourceId}.objects`, tags: ['resource:objects'], destination: attioObjectsRaw, read: readObjects }),
      ...source.objects.flatMap((object) => [
        defineStream({ ...streamOptions, id: `${source.sourceId}.records.${object}`, tags: ['resource:records', `object:${object}`], destination: attioRecordsRaw, read: (context) => readRecords(context, object) }),
        defineStream({ ...streamOptions, id: `${source.sourceId}.object_attributes.${object}`, tags: ['resource:object_attributes', `object:${object}`], destination: attioObjectAttributesRaw, read: (context) => readObjectAttributes(context, object) }),
      ]),
      defineStream({ ...streamOptions, id: `${source.sourceId}.lists`, tags: ['resource:lists'], destination: attioListsRaw, read: readLists }),
      ...source.lists.flatMap((list) => [
        defineStream({ ...streamOptions, id: `${source.sourceId}.entries.${list}`, tags: ['resource:entries', `list:${list}`], destination: attioEntriesRaw, read: (context) => readEntries(context, list) }),
        defineStream({ ...streamOptions, id: `${source.sourceId}.list_attributes.${list}`, tags: ['resource:list_attributes', `list:${list}`], destination: attioListAttributesRaw, read: (context) => readListAttributes(context, list) }),
      ]),
      defineStream({ ...streamOptions, id: `${source.sourceId}.notes`, tags: ['resource:notes'], destination: attioNotesRaw, read: readNotes }),
      defineStream({ ...streamOptions, id: `${source.sourceId}.tasks`, tags: ['resource:tasks'], destination: attioTasksRaw, read: readTasks }),
      defineStream({ ...streamOptions, id: `${source.sourceId}.members`, tags: ['resource:members'], destination: attioMembersRaw, read: readMembers }),
    ],
  })
}

export const attio = createAttioPipeline()
