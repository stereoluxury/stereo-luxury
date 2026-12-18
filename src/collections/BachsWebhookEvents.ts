import type { CollectionConfig } from 'payload'

import { adminOnly } from '@/access/adminOnly'

export const BachsWebhookEvents: CollectionConfig = {
  slug: 'bachs-webhook-events',
  access: {
    create: adminOnly,
    delete: adminOnly,
    read: adminOnly,
    update: adminOnly,
  },
  admin: {
    group: 'Commerce',
    useAsTitle: 'eventID',
    defaultColumns: ['eventID', 'eventType', 'checkoutID', 'createdAt'],
  },
  fields: [
    { name: 'eventID', type: 'text', required: true, unique: true, index: true },
    { name: 'eventType', type: 'text', required: true },
    { name: 'checkoutID', type: 'text' },
    { name: 'orderID', type: 'text', index: true },
  ],
  timestamps: true,
}
