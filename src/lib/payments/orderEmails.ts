import type { Payload, PayloadRequest } from 'payload'

import { AdminOrderNotificationEmailHtml, formatPrice } from '@/components/Emails/AdminOrderEmail'
import { OrderConfirmationEmailHtml } from '@/components/Emails/RecieptEmail'

export async function sendOrderEmails({
  orderID,
  payload,
  req,
}: {
  orderID: string
  payload: Payload
  req: PayloadRequest
}): Promise<void> {
  const order = await payload.findByID({
    collection: 'orders',
    depth: 2,
    id: orderID,
    overrideAccess: true,
    req,
  })
  if (!order) throw new Error(`Order ${orderID} was not found`)

  const customerEmail = order.customerEmail
  if (!customerEmail) throw new Error(`Order ${orderID} has no customer email`)

  if (!order.receiptEmailSentAt) {
    const html = await OrderConfirmationEmailHtml({ order })
    await payload.sendEmail({
      to: customerEmail,
      subject: `Order Confirmation - #${order.id.slice(0, 8).toUpperCase()}`,
      html,
    })
    await payload.update({
      collection: 'orders',
      data: { receiptEmailSentAt: new Date().toISOString() },
      id: order.id,
      overrideAccess: true,
      req,
    })
  }

  const adminEmail = process.env.ADMIN_EMAIL
  if (!adminEmail) {
    throw new Error('ADMIN_EMAIL is required to deliver the order notification')
  }

  if (!order.adminNotificationSentAt) {
    const html = await AdminOrderNotificationEmailHtml({ order })
    await payload.sendEmail({
      to: adminEmail,
      subject: `New Order #${order.id.toUpperCase()} - ${formatPrice(order.amount ?? 0, order.currency ?? 'NGN')}`,
      html,
    })
    await payload.update({
      collection: 'orders',
      data: { adminNotificationSentAt: new Date().toISOString() },
      id: order.id,
      overrideAccess: true,
      req,
    })
  }
}
