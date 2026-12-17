import { Sync } from '@chkit/plugin-sync/effect'

import { Lemlist } from './client.js'
import { lemlistConfig, type LemlistReaderConfig } from './config.js'
import { createActivityWindow, lemlist_activitiesRaw, readActivities } from './sources/activities.js'
import { lemlist_campaignsRaw, readCampaigns } from './sources/campaigns.js'
import { lemlist_contactsRaw, readContacts } from './sources/contacts.js'
import { lemlist_companiesRaw, readCompanies } from './sources/companies.js'
import { lemlist_campaignLeadsRaw, readCampaignLeads } from './sources/campaign-leads.js'
import { lemlist_inboxConversationsRaw, readInboxConversations } from './sources/inbox-conversations.js'
import { lemlist_inboxMessagesRaw, readInboxMessages } from './sources/inbox-messages.js'

/** One account pipeline; every resource owns its discovery and checkpoint. */
export function createLemlistPipeline(config: LemlistReaderConfig = lemlistConfig) {
  const source = { ...config, start: new Date(config.start), inboxUserIds: config.inboxUserIds ? [...config.inboxUserIds] : undefined }
  return Sync.definePipeline({
    id: source.sourceId, tags: ['provider:lemlist'], maxStreams: 1, maxFetches: 1,
    layer: Lemlist.layer(source),
    streams: ({ defineStream }) => [
      defineStream({
        id: `${source.sourceId}.activities`, tags: ['resource:activities'], destination: lemlist_activitiesRaw,
        incremental: createActivityWindow(source), batchSize: 500,
        read: readActivities,
      }),
      defineStream({
        id: `${source.sourceId}.campaigns`, tags: ['resource:campaigns'], destination: lemlist_campaignsRaw,
        read: readCampaigns,
      }),
      defineStream({ id: `${source.sourceId}.contacts`, tags: ['resource:contacts'], destination: lemlist_contactsRaw,
        read: readContacts }),
      defineStream({ id: `${source.sourceId}.companies`, tags: ['resource:companies'], destination: lemlist_companiesRaw,
        read: readCompanies }),
      defineStream({ id: `${source.sourceId}.campaign_leads`, tags: ['resource:campaign_leads'], destination: lemlist_campaignLeadsRaw,
        read: readCampaignLeads }),
      defineStream({ id: `${source.sourceId}.inbox_conversations`, tags: ['resource:inbox_conversations'], destination: lemlist_inboxConversationsRaw,
        read: readInboxConversations }),
      defineStream({ id: `${source.sourceId}.inbox_messages`, tags: ['resource:inbox_messages'], destination: lemlist_inboxMessagesRaw,
        read: readInboxMessages }),
    ],
  })
}

export const lemlistPipeline = createLemlistPipeline()
