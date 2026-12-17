import { Sync } from '@chkit/plugin-sync/effect'
import { attioLayer } from './client.js'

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
  const boundConfig = { ...config, objects: [...config.objects], lists: [...config.lists] }
  return Sync.definePipeline({
    id: boundConfig.sourceId,
    tags: ['provider:attio'],
    maxStreams: 1,
    maxFetches: 1,
    maxLoads: 1,
    layer: attioLayer(boundConfig),
    streams: ({ defineStream }) => [
      defineStream({ ...streamOptions, id: `${boundConfig.sourceId}.objects`, tags: ['resource:objects'], destination: attioObjectsRaw, read: readObjects }),
      ...boundConfig.objects.flatMap((object) => [
        defineStream({ ...streamOptions, id: `${boundConfig.sourceId}.records.${object}`, tags: ['resource:records', `object:${object}`], destination: attioRecordsRaw, read: (context) => readRecords(context, object) }),
        defineStream({ ...streamOptions, id: `${boundConfig.sourceId}.object_attributes.${object}`, tags: ['resource:object_attributes', `object:${object}`], destination: attioObjectAttributesRaw, read: (context) => readObjectAttributes(context, object) }),
      ]),
      defineStream({ ...streamOptions, id: `${boundConfig.sourceId}.lists`, tags: ['resource:lists'], destination: attioListsRaw, read: readLists }),
      ...boundConfig.lists.flatMap((list) => [
        defineStream({ ...streamOptions, id: `${boundConfig.sourceId}.entries.${list}`, tags: ['resource:entries', `list:${list}`], destination: attioEntriesRaw, read: (context) => readEntries(context, list) }),
        defineStream({ ...streamOptions, id: `${boundConfig.sourceId}.list_attributes.${list}`, tags: ['resource:list_attributes', `list:${list}`], destination: attioListAttributesRaw, read: (context) => readListAttributes(context, list) }),
      ]),
      defineStream({ ...streamOptions, id: `${boundConfig.sourceId}.notes`, tags: ['resource:notes'], destination: attioNotesRaw, read: readNotes }),
      defineStream({ ...streamOptions, id: `${boundConfig.sourceId}.tasks`, tags: ['resource:tasks'], destination: attioTasksRaw, read: readTasks }),
      defineStream({ ...streamOptions, id: `${boundConfig.sourceId}.members`, tags: ['resource:members'], destination: attioMembersRaw, read: readMembers }),
    ],
  })
}

export const attio = createAttioPipeline()
