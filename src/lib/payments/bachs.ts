import { createHash, randomUUID } from 'node:crypto'
import {
  Bachs,
  BachsApiError,
  BachsNetworkError,
  BachsResponseError,
  BachsWebhookError,
  webhooks,
} from '@bachs/sdk'
import type { PaymentAdapter } from '@payloadcms/plugin-ecommerce/types'
import type { Address, Cart, Order, Transaction } from '@/payload-types'
import type { Payload, PayloadRequest } from 'payload'

import { flattenCart, getProductId, getVariantId } from '@/lib/cartSnapshot'
import { getBachsCheckoutOrigin } from '@/lib/payments/bachsCheckoutConfig'

const SUPPORTED_CURRENCIES = ['NGN', 'USD'] as const
const ORDER_LOOKUP_LIMIT = 1

type PaymentData = {
  billingAddress?: Partial<Address>
  cart?: Cart
  currency?: string
  customerEmail?: string
  email?: string
  shippingAddress?: Partial<Address>
}

type CheckoutResult = {
  message: string
  checkoutURL?: string
  checkoutID?: string
  orderID: string
  accessToken?: string
  alreadyCompleted?: boolean
}

type EventEnvelope = ReturnType<typeof webhooks.constructEvent>

function getBachsClient(): Bachs {
  const apiKey = process.env.BACHS_API_KEY
  if (!apiKey) throw new Error('Bachs API key is required')
  return new Bachs({ apiKey })
}

function safeBachsErrorDetails(error: unknown): Record<string, unknown> {
  if (
    error instanceof BachsApiError ||
    error instanceof BachsNetworkError ||
    error instanceof BachsResponseError
  ) {
    return {
      errorType: error.name,
      ...(error instanceof BachsApiError
        ? { statusCode: error.statusCode, errorCode: error.errorCode }
        : {}),
      ...(error instanceof BachsNetworkError ? { outcomeUnknown: error.outcomeUnknown } : {}),
      ...(error instanceof BachsResponseError ? { outcomeUnknown: error.outcomeUnknown } : {}),
    }
  }

  return { errorType: error instanceof Error ? error.name : 'UnknownError' }
}

function getRecordID(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'object' && value !== null && 'id' in value) {
    return typeof value.id === 'string' ? value.id : undefined
  }
  return undefined
}

function getEventString(event: EventEnvelope, key: string): string | undefined {
  const value = event.data[key]
  return typeof value === 'string' ? value : undefined
}

function isSupportedCurrency(value: string): value is (typeof SUPPORTED_CURRENCIES)[number] {
  return SUPPORTED_CURRENCIES.includes(value as (typeof SUPPORTED_CURRENCIES)[number])
}

function getOrderName(address: Partial<Address> | undefined, email: string): string {
  const name = [address?.firstName, address?.lastName]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
    .trim()

  return name || email.split('@')[0] || 'Customer'
}

function moneyToMinorUnits(value: string): bigint | undefined {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value)
  if (!match) return undefined

  return BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'))
}

export function formatBachsAmountFromMinorUnits(amountInMinorUnits: number): string {
  if (!Number.isSafeInteger(amountInMinorUnits) || amountInMinorUnits <= 0) {
    throw new Error('Cart total must be a positive amount')
  }

  const wholeUnits = Math.floor(amountInMinorUnits / 100)
  const fraction = String(amountInMinorUnits % 100).padStart(2, '0')
  return `${wholeUnits}.${fraction}`
}

function getCartSnapshotHash(
  items: Awaited<ReturnType<typeof flattenCart>>,
  currency: string,
  amountInMinorUnits: number,
): string {
  const snapshot = items.map((item) => ({
    product: getProductId(item.product),
    variant: getVariantId(item.variant),
    quantity: item.quantity,
    unitPrice: item.unitPrice,
  }))

  return createHash('sha256')
    .update(
      JSON.stringify({
        currency,
        amount: formatBachsAmountFromMinorUnits(amountInMinorUnits),
        items: snapshot,
      }),
    )
    .digest('hex')
}

async function findTransactionByID(
  payload: Payload,
  req: PayloadRequest,
  id: string,
): Promise<Transaction | undefined> {
  const result = await payload.find({
    collection: 'transactions',
    depth: 0,
    limit: ORDER_LOOKUP_LIMIT,
    overrideAccess: true,
    req,
    where: { id: { equals: id } },
  })

  return result.docs[0] as Transaction | undefined
}

async function findTransactionByCheckout(
  payload: Payload,
  req: PayloadRequest,
  checkoutID: string,
): Promise<Transaction | undefined> {
  const result = await payload.find({
    collection: 'transactions',
    depth: 0,
    limit: ORDER_LOOKUP_LIMIT,
    overrideAccess: true,
    req,
    where: { 'bachs.checkoutId': { equals: checkoutID } },
  })

  return result.docs[0] as Transaction | undefined
}

async function findTransactionByReference(
  payload: Payload,
  req: PayloadRequest,
  reference: string,
): Promise<Transaction | undefined> {
  const result = await payload.find({
    collection: 'transactions',
    depth: 0,
    limit: ORDER_LOOKUP_LIMIT,
    overrideAccess: true,
    req,
    where: { 'bachs.reference': { equals: reference } },
  })

  return result.docs[0] as Transaction | undefined
}

async function findOrderByReference(
  payload: Payload,
  req: PayloadRequest,
  reference: string,
): Promise<Order | undefined> {
  const result = await payload.find({
    collection: 'orders',
    depth: 0,
    limit: ORDER_LOOKUP_LIMIT,
    overrideAccess: true,
    req,
    where: {
      or: [{ id: { equals: reference } }, { bachsReference: { equals: reference } }],
    },
  })

  return result.docs[0] as Order | undefined
}

async function updateTransaction(
  payload: Payload,
  req: PayloadRequest,
  transaction: Transaction,
  data: Record<string, unknown>,
): Promise<void> {
  await payload.update({
    collection: 'transactions',
    data,
    id: transaction.id,
    overrideAccess: true,
    req,
  })
}

async function releaseCartReservation(
  payload: Payload,
  req: PayloadRequest,
  transaction: Transaction,
): Promise<void> {
  const cartID = getRecordID(transaction.cart)
  if (!cartID) return

  await payload.db.updateOne({
    collection: 'carts',
    data: { activeBachsTransaction: null },
    req,
    where: {
      and: [{ id: { equals: cartID } }, { activeBachsTransaction: { equals: transaction.id } }],
    },
  })
}

async function markCheckoutAttempt(
  payload: Payload,
  req: PayloadRequest,
  transaction: Transaction,
  status: 'failed' | 'expired',
): Promise<void> {
  const orderID = getRecordID(transaction.order)
  await updateTransaction(payload, req, transaction, {
    ...(status === 'failed' ? { status: 'failed' } : { status: 'expired' }),
    bachs: {
      ...transaction.bachs,
      checkoutStatus: status,
      attemptStatus: status,
    },
  })

  if (orderID) {
    await payload.update({
      collection: 'orders',
      data: { paymentAttemptStatus: status },
      id: orderID,
      overrideAccess: true,
      req,
    })
  }

  await releaseCartReservation(payload, req, transaction)
}

function isUncertainBachsWrite(error: unknown): boolean {
  return (
    (error instanceof BachsApiError ||
      error instanceof BachsNetworkError ||
      error instanceof BachsResponseError) &&
    error.outcomeUnknown
  )
}

async function getActiveCheckout(
  payload: Payload,
  req: PayloadRequest,
  client: Bachs,
  cartID: string,
  snapshotHash: string,
): Promise<CheckoutResult | undefined> {
  const cart = await payload.findByID({
    collection: 'carts',
    depth: 0,
    id: cartID,
    overrideAccess: true,
    req,
  })
  const activeTransactionID = cart.activeBachsTransaction
  if (typeof activeTransactionID !== 'string' || !activeTransactionID) return undefined

  const transaction = await findTransactionByID(payload, req, activeTransactionID)
  if (!transaction) {
    throw new Error('A checkout for this cart is being reconciled. Please try again later.')
  }

  const orderID = getRecordID(transaction.order)
  if (!orderID) throw new Error('The active Bachs checkout has no associated order')
  const order = await payload.findByID({
    collection: 'orders',
    depth: 0,
    id: orderID,
    overrideAccess: true,
    req,
  })

  if (order.paymentStatus === 'review') {
    throw new Error('This order is under review. Please contact support before retrying.')
  }

  if (transaction.status === 'succeeded' || order.paymentStatus === 'paid') {
    return {
      message: 'Payment has already completed',
      orderID: order.id,
      accessToken: order.accessToken ?? undefined,
      alreadyCompleted: true,
    }
  }

  if (transaction.status === 'failed' || transaction.status === 'expired') {
    await releaseCartReservation(payload, req, transaction)
    return undefined
  }

  if (transaction.bachs?.checkoutStatus === 'reconciliation_required') {
    throw new Error('The checkout is being reconciled. Please contact support before retrying.')
  }

  if (
    transaction.bachs?.checkoutStatus !== 'ready' ||
    typeof transaction.bachs.checkoutId !== 'string' ||
    typeof transaction.bachs.checkoutUrl !== 'string'
  ) {
    throw new Error('A checkout for this cart is already being created. Please try again shortly.')
  }

  let checkout: Awaited<ReturnType<Bachs['checkoutSessions']['get']>>
  try {
    checkout = await client.checkoutSessions.get(transaction.bachs.checkoutId)
  } catch (error) {
    payload.logger.error(
      { ...safeBachsErrorDetails(error), transactionID: transaction.id },
      'Unable to retrieve the active Bachs checkout',
    )
    throw new Error('Unable to verify the existing checkout. Please try again shortly.')
  }
  if (checkout.status === 'completed') {
    return {
      message: 'Payment is being confirmed',
      checkoutID: transaction.bachs.checkoutId,
      orderID: order.id,
      accessToken: order.accessToken ?? undefined,
      alreadyCompleted: true,
    }
  }

  if (checkout.status === 'expired') {
    await markCheckoutAttempt(payload, req, transaction, 'expired')
    return undefined
  }

  if (checkout.status !== 'open') {
    throw new Error('The existing Bachs checkout cannot be resumed. Please contact support.')
  }

  if (transaction.bachs.cartSnapshotHash !== snapshotHash) {
    await updateTransaction(payload, req, transaction, {
      bachs: {
        ...transaction.bachs,
        checkoutStatus: 'superseded',
      },
    })
    await releaseCartReservation(payload, req, transaction)
    return undefined
  }

  return {
    message: 'Checkout resumed',
    checkoutURL: transaction.bachs.checkoutUrl,
    checkoutID: transaction.bachs.checkoutId,
    orderID: order.id,
    accessToken: order.accessToken ?? undefined,
  }
}

async function createBachsCheckout({
  data,
  req,
  transactionsSlug,
}: Parameters<NonNullable<PaymentAdapter['initiatePayment']>>[0]): Promise<CheckoutResult> {
  const payload = req.payload
  const paymentData = data as PaymentData
  const cart = paymentData.cart
  const customerEmail = (req.user?.email || paymentData.customerEmail || paymentData.email || '')
    .trim()
    .toLowerCase()

  if (!cart?.id || !cart.items?.length) throw new Error('Cart is empty or not provided')
  if (!customerEmail) throw new Error('A valid customer email is required to make a purchase')

  const currencyValue = (paymentData.currency || cart.currency || 'NGN').toUpperCase()
  if (!isSupportedCurrency(currencyValue)) {
    const currency = currencyValue
    throw new Error(`Unsupported Bachs currency: ${currency}`)
  }
  const currency = currencyValue

  const items = await flattenCart(cart, currency, payload)
  const amountInMinorUnits = items.reduce((total, item) => {
    if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0) {
      throw new Error('Cart item quantity must be a positive integer')
    }
    if (
      typeof item.unitPrice !== 'number' ||
      !Number.isSafeInteger(item.unitPrice) ||
      item.unitPrice < 0
    ) {
      throw new Error('Cart item price is invalid')
    }

    return total + item.unitPrice * item.quantity
  }, 0)
  if (!Number.isSafeInteger(amountInMinorUnits)) throw new Error('Cart total is too large')
  const amountString = formatBachsAmountFromMinorUnits(amountInMinorUnits)
  const snapshotHash = getCartSnapshotHash(items, currency, amountInMinorUnits)
  const client = getBachsClient()

  const activeCheckout = await getActiveCheckout(payload, req, client, cart.id, snapshotHash)
  if (activeCheckout) return activeCheckout

  const order = await payload.create({
    collection: 'orders',
    data: {
      ...(req.user ? { customer: req.user.id } : {}),
      customerEmail,
      amount: amountInMinorUnits,
      currency,
      items,
      shippingAddress: paymentData.shippingAddress ?? paymentData.billingAddress,
      status: 'processing',
      paymentStatus: 'pending',
    },
    depth: 0,
    overrideAccess: true,
    req,
  })

  const idempotencyKey = randomUUID()
  let transaction: Transaction | undefined

  try {
    transaction = (await payload.create({
      collection: transactionsSlug as 'transactions',
      data: {
        ...(req.user ? { customer: req.user.id } : {}),
        customerEmail,
        amount: amountInMinorUnits,
        billingAddress: paymentData.billingAddress,
        shippingAddress: paymentData.shippingAddress ?? paymentData.billingAddress,
        cart: cart.id,
        currency,
        items,
        order: order.id,
        paymentMethod: 'bachs',
        status: 'pending',
        bachs: {
          reference: order.id,
          idempotencyKey,
          checkoutStatus: 'creating',
          cartSnapshotHash: snapshotHash,
        },
      },
      depth: 0,
      overrideAccess: true,
      req,
    })) as Transaction

    await payload.update({
      collection: 'orders',
      data: { transactions: [transaction.id], bachsReference: order.id },
      id: order.id,
      overrideAccess: true,
      req,
    })
  } catch (error) {
    if (transaction) {
      await payload.delete({
        collection: 'transactions',
        id: transaction.id,
        overrideAccess: true,
        req,
      })
    }
    await payload.delete({
      collection: 'orders',
      id: order.id,
      overrideAccess: true,
      req,
    })
    throw error
  }

  if (!transaction) throw new Error('Unable to persist the Bachs transaction')

  const reservedCart = await payload.db.updateOne({
    collection: 'carts',
    data: { activeBachsTransaction: transaction.id },
    req,
    where: {
      and: [
        { id: { equals: cart.id } },
        {
          or: [
            { activeBachsTransaction: { equals: null } },
            { activeBachsTransaction: { exists: false } },
          ],
        },
      ],
    },
  })

  if (!reservedCart) {
    await payload.delete({
      collection: 'transactions',
      id: transaction.id,
      overrideAccess: true,
      req,
    })
    await payload.delete({
      collection: 'orders',
      id: order.id,
      overrideAccess: true,
      req,
    })
    throw new Error('A checkout was started in another request. Please try again.')
  }

  const name = getOrderName(paymentData.billingAddress, customerEmail)

  let checkout: Awaited<ReturnType<Bachs['checkoutSessions']['create']>>
  try {
    checkout = await client.checkoutSessions.create(
      {
        pricing: { amount: amountString, currency },
        customer: {
          email: customerEmail,
          name,
          ...(paymentData.billingAddress?.phone
            ? { phone_number: paymentData.billingAddress.phone }
            : {}),
        },
        reference: order.id,
        metadata: { order_id: order.id, transaction_id: transaction.id },
      },
      { idempotencyKey },
    )
  } catch (error) {
    if (isUncertainBachsWrite(error)) {
      await updateTransaction(payload, req, transaction, {
        bachs: {
          ...transaction.bachs,
          checkoutStatus: 'reconciliation_required',
        },
      })
    } else {
      await markCheckoutAttempt(payload, req, transaction, 'failed')
    }

    payload.logger.error(
      {
        ...safeBachsErrorDetails(error),
        orderID: order.id,
        transactionID: transaction.id,
      },
      'Unable to create Bachs checkout',
    )
    throw new Error(
      isUncertainBachsWrite(error)
        ? 'Checkout creation has an unknown outcome and is being reconciled. Please contact support before retrying.'
        : 'Unable to start secure checkout. Please try again.',
    )
  }

  const validCheckoutURL = Boolean(getBachsCheckoutOrigin(checkout.checkout_url))
  if (!validCheckoutURL) {
    await updateTransaction(payload, req, transaction, {
      bachs: {
        ...transaction.bachs,
        checkoutId: checkout.checkout_id,
        checkoutUrl: checkout.checkout_url,
        checkoutStatus: 'reconciliation_required',
      },
    })
    throw new Error('Bachs returned a checkout that must be reconciled before it can be opened')
  }

  try {
    await updateTransaction(payload, req, transaction, {
      bachs: {
        ...transaction.bachs,
        checkoutId: checkout.checkout_id,
        checkoutUrl: checkout.checkout_url,
        checkoutStatus: 'ready',
      },
    })
    await payload.update({
      collection: 'orders',
      data: { bachsCheckoutId: checkout.checkout_id },
      id: order.id,
      overrideAccess: true,
      req,
    })
  } catch (error) {
    try {
      await updateTransaction(payload, req, transaction, {
        bachs: {
          ...transaction.bachs,
          checkoutId: checkout.checkout_id,
          checkoutUrl: checkout.checkout_url,
          checkoutStatus: 'ready',
        },
      })
    } catch (persistError) {
      try {
        await updateTransaction(payload, req, transaction, {
          bachs: {
            ...transaction.bachs,
            checkoutId: checkout.checkout_id,
            checkoutUrl: checkout.checkout_url,
            checkoutStatus: 'reconciliation_required',
          },
        })
      } catch (reconciliationError) {
        payload.logger.error(
          {
            ...safeBachsErrorDetails(reconciliationError),
            orderID: order.id,
            transactionID: transaction.id,
          },
          'Unable to mark the Bachs checkout for reconciliation',
        )
      }
      payload.logger.error(
        {
          ...safeBachsErrorDetails(persistError),
          orderID: order.id,
          transactionID: transaction.id,
        },
        'Unable to persist the created Bachs checkout',
      )
    }

    payload.logger.error(
      {
        errorType: error instanceof Error ? error.name : 'UnknownError',
        orderID: order.id,
        transactionID: transaction.id,
      },
      'Unable to persist Bachs checkout details',
    )
    throw new Error('Checkout was created but could not be fully saved. Please try again shortly.')
  }

  return {
    message: 'Bachs checkout created',
    checkoutURL: checkout.checkout_url,
    checkoutID: checkout.checkout_id,
    orderID: order.id,
    accessToken: order.accessToken ?? undefined,
  }
}

async function findWebhookTransaction(
  payload: Payload,
  req: PayloadRequest,
  checkoutID: string | undefined,
  reference: string | undefined,
): Promise<Transaction | undefined> {
  if (checkoutID) {
    const byCheckout = await findTransactionByCheckout(payload, req, checkoutID)
    if (byCheckout) return byCheckout
  }

  if (reference) return findTransactionByReference(payload, req, reference)
  return undefined
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000
}

async function decrementInventory(
  payload: Payload,
  req: PayloadRequest,
  order: Order,
): Promise<boolean> {
  const decrementedItems: Array<{
    collection: 'products' | 'variants'
    id: string
    quantity: number
  }> = []

  for (const item of order.items ?? []) {
    const productID = getProductId(item.product)
    const variantID = getVariantId(item.variant)
    const inventoryID = variantID || productID
    const collection = variantID ? 'variants' : 'products'
    const quantity = item.quantity
    if (!inventoryID || !Number.isSafeInteger(quantity) || quantity <= 0) {
      throw new Error('Order contains an invalid inventory item')
    }

    const updated = await payload.db.updateOne({
      collection,
      data: { inventory: { $inc: quantity * -1 } },
      req,
      where: {
        and: [{ id: { equals: inventoryID } }, { inventory: { greater_than_equal: quantity } }],
      },
    })

    if (!updated) {
      for (const decremented of decrementedItems.reverse()) {
        await payload.db.updateOne({
          collection: decremented.collection,
          data: { inventory: { $inc: decremented.quantity } },
          id: decremented.id,
          req,
        })
      }
      return false
    }

    decrementedItems.push({ collection, id: inventoryID, quantity })
  }

  return true
}

export async function processBachsWebhookEvent({
  checkout,
  event,
  payload,
  req,
  transaction: initialTransaction,
}: {
  checkout?: Awaited<ReturnType<Bachs['checkoutSessions']['get']>>
  event: EventEnvelope
  payload: Payload
  req: PayloadRequest
  transaction?: Transaction
}): Promise<Response> {
  const checkoutID = getEventString(event, 'checkout_id') ?? checkout?.checkout_id
  const eventReference = getEventString(event, 'reference')
  const reference = checkout?.reference ?? eventReference
  const eventOrderID = reference

  if (event.type === 'checkout.completed' || event.type === 'collection.succeeded') {
    if (!checkoutID || !checkout) {
      return Response.json({ message: 'Checkout ID is missing' }, { status: 400 })
    }
    if (checkout.status !== 'completed') {
      return Response.json({ message: 'Checkout is not completed yet' }, { status: 503 })
    }
  }

  const transaction =
    initialTransaction ?? (await findWebhookTransaction(payload, req, checkoutID, reference))
  const orderID = getRecordID(transaction?.order) ?? eventOrderID
  const order = orderID ? await findOrderByReference(payload, req, orderID) : undefined
  const isSuccessfulCheckout =
    event.type === 'checkout.completed' || event.type === 'collection.succeeded'
  if (isSuccessfulCheckout && (!transaction || !order)) {
    return Response.json({ message: 'The order is not available yet' }, { status: 503 })
  }

  const transactionID = await payload.db.beginTransaction()
  if (!transactionID) throw new Error('Unable to start the payment database transaction')
  const transactionReq = { ...req, transactionID } as PayloadRequest

  try {
    await payload.create({
      collection: 'bachs-webhook-events',
      data: {
        eventID: event.id,
        eventType: event.type,
        checkoutID,
        orderID: order?.id,
      },
      overrideAccess: true,
      req: transactionReq,
    })

    if (!transaction || !order) {
      await payload.db.commitTransaction(transactionID)
      return Response.json({ received: true })
    }

    const currentOrder = (await payload.findByID({
      collection: 'orders',
      depth: 0,
      id: order.id,
      overrideAccess: true,
      req: transactionReq,
    })) as Order
    const currentTransaction = (await payload.findByID({
      collection: 'transactions',
      depth: 0,
      id: transaction.id,
      overrideAccess: true,
      req: transactionReq,
    })) as Transaction

    if (event.type === 'collection.failed' || event.type === 'checkout.expired') {
      if (currentOrder.paymentStatus !== 'paid' && currentOrder.paymentStatus !== 'review') {
        const eventTime = Date.parse(event.created_at)
        const lastEventTime = currentOrder.bachsLastEventCreatedAt
          ? Date.parse(currentOrder.bachsLastEventCreatedAt)
          : 0

        if (Number.isFinite(eventTime) && eventTime > lastEventTime) {
          const attemptStatus = event.type === 'collection.failed' ? 'failed' : 'expired'
          await payload.update({
            collection: 'orders',
            data: {
              paymentAttemptStatus: attemptStatus,
              bachsLastEventCreatedAt: event.created_at,
            },
            id: currentOrder.id,
            overrideAccess: true,
            req: transactionReq,
          })
          await payload.update({
            collection: 'transactions',
            data: {
              bachs: {
                ...currentTransaction.bachs,
                attemptStatus,
                lastEventCreatedAt: event.created_at,
              },
            },
            id: currentTransaction.id,
            overrideAccess: true,
            req: transactionReq,
          })
        }
      }

      await payload.db.commitTransaction(transactionID)
      return Response.json({ received: true })
    }

    if (event.type !== 'checkout.completed' && event.type !== 'collection.succeeded') {
      await payload.db.commitTransaction(transactionID)
      return Response.json({ received: true })
    }

    if (
      !checkout ||
      checkout.reference !== currentOrder.bachsReference ||
      (currentOrder.bachsCheckoutId && currentOrder.bachsCheckoutId !== checkout.checkout_id) ||
      (currentTransaction.bachs?.checkoutId &&
        currentTransaction.bachs.checkoutId !== checkout.checkout_id)
    ) {
      if (currentOrder.paymentStatus !== 'paid') {
        await payload.update({
          collection: 'orders',
          data: {
            paymentStatus: 'review',
            bachsReviewReason: 'checkout_reference_mismatch',
          },
          id: currentOrder.id,
          overrideAccess: true,
          req: transactionReq,
        })
      }
      await payload.db.commitTransaction(transactionID)
      return Response.json({ received: true })
    }

    const expectedAmount =
      typeof currentOrder.amount === 'number'
        ? formatBachsAmountFromMinorUnits(currentOrder.amount)
        : undefined
    const actualAmount =
      typeof checkout.amount === 'string' ? moneyToMinorUnits(checkout.amount) : undefined
    const expectedMinorAmount = expectedAmount ? moneyToMinorUnits(expectedAmount) : undefined
    const amountMatches =
      actualAmount !== undefined &&
      expectedMinorAmount !== undefined &&
      actualAmount === expectedMinorAmount
    const currencyMatches =
      typeof checkout.currency === 'string' &&
      checkout.currency.toUpperCase() === currentOrder.currency?.toUpperCase()

    if (!amountMatches || !currencyMatches) {
      if (currentOrder.paymentStatus !== 'paid') {
        await payload.update({
          collection: 'orders',
          data: {
            paymentStatus: 'review',
            bachsReviewReason: 'amount_or_currency_mismatch',
          },
          id: currentOrder.id,
          overrideAccess: true,
          req: transactionReq,
        })
      }
      await payload.db.commitTransaction(transactionID)
      return Response.json({ received: true })
    }

    if (currentOrder.paymentStatus !== 'paid' && currentOrder.paymentStatus !== 'review') {
      const inventoryAvailable = await decrementInventory(payload, transactionReq, currentOrder)

      const cartID = getRecordID(currentTransaction.cart)
      if (cartID) {
        await payload.db.updateOne({
          collection: 'carts',
          data: {
            activeBachsTransaction: null,
            items: [],
            purchasedAt: new Date().toISOString(),
            subtotal: 0,
          },
          req: transactionReq,
          where: {
            and: [
              { id: { equals: cartID } },
              { activeBachsTransaction: { equals: currentTransaction.id } },
            ],
          },
        })
      }

      await payload.update({
        collection: 'orders',
        data: {
          paymentStatus: inventoryAvailable ? 'paid' : 'review',
          paymentAttemptStatus: null,
          bachsCheckoutId: checkout.checkout_id,
          bachsLastEventCreatedAt: event.created_at,
          ...(!inventoryAvailable
            ? { bachsReviewReason: 'insufficient_inventory_after_payment' }
            : {}),
        },
        id: currentOrder.id,
        overrideAccess: true,
        req: transactionReq,
      })
      await payload.update({
        collection: 'transactions',
        data: {
          bachs: {
            ...currentTransaction.bachs,
            checkoutId: checkout.checkout_id,
            checkoutStatus: 'completed',
            lastEventCreatedAt: event.created_at,
          },
          status: 'succeeded',
        },
        id: currentTransaction.id,
        overrideAccess: true,
        req: transactionReq,
      })
      if (inventoryAvailable) {
        await payload.jobs.queue({
          task: 'sendOrderEmails',
          input: { orderID: currentOrder.id },
          req: transactionReq,
        })
      }
    }

    await payload.db.commitTransaction(transactionID)
    return Response.json({ received: true })
  } catch (error) {
    await payload.db.rollbackTransaction(transactionID)
    if (isDuplicateKeyError(error)) return Response.json({ received: true })
    throw error
  }
}

export async function handleBachsWebhook(req: PayloadRequest): Promise<Response> {
  const secret = process.env.BACHS_WEBHOOK_SECRET
  if (!secret) {
    req.payload.logger.error('Bachs webhook secret is not configured')
    return Response.json({ message: 'Payment service is unavailable' }, { status: 503 })
  }

  let event: EventEnvelope
  try {
    if (typeof req.text !== 'function') {
      return Response.json({ message: 'Webhook request body is unavailable' }, { status: 400 })
    }
    const rawBody = await req.text()
    event = webhooks.constructEvent(rawBody, req.headers, secret)
  } catch (error) {
    if (error instanceof BachsWebhookError) {
      return Response.json({ message: 'Invalid Bachs signature' }, { status: 400 })
    }
    throw error
  }

  if (
    event.type !== 'checkout.completed' &&
    event.type !== 'collection.succeeded' &&
    event.type !== 'collection.failed' &&
    event.type !== 'checkout.expired'
  ) {
    return Response.json({ received: true })
  }

  try {
    const checkoutID = getEventString(event, 'checkout_id')
    const eventReference = getEventString(event, 'reference')
    const initialTransaction = await findWebhookTransaction(
      req.payload,
      req,
      checkoutID,
      eventReference,
    )
    let checkout: Awaited<ReturnType<Bachs['checkoutSessions']['get']>> | undefined

    if (event.type === 'checkout.completed' || event.type === 'collection.succeeded') {
      if (!checkoutID) {
        return Response.json({ message: 'Checkout ID is missing' }, { status: 400 })
      }
      checkout = await getBachsClient().checkoutSessions.get(checkoutID)
    }

    const transaction =
      initialTransaction ??
      (await findWebhookTransaction(
        req.payload,
        req,
        checkoutID,
        checkout?.reference ?? eventReference,
      ))

    return await processBachsWebhookEvent({
      checkout,
      event,
      payload: req.payload,
      req,
      transaction,
    })
  } catch (error) {
    req.payload.logger.error(
      {
        ...safeBachsErrorDetails(error),
        eventID: event.id,
        eventType: event.type,
      },
      'Unable to process Bachs webhook',
    )
    return Response.json({ message: 'Unable to process payment webhook' }, { status: 500 })
  }
}

export const bachsAdapter = (): PaymentAdapter => ({
  name: 'bachs',
  label: 'Bachs',
  group: {
    name: 'bachs',
    type: 'group',
    admin: {
      condition: (data) => data?.paymentMethod === 'bachs',
    },
    fields: [
      { name: 'reference', type: 'text', label: 'Bachs Reference', index: true },
      { name: 'checkoutId', type: 'text', label: 'Bachs Checkout ID', index: true },
      { name: 'checkoutUrl', type: 'text', admin: { hidden: true } },
      { name: 'idempotencyKey', type: 'text', admin: { hidden: true } },
      { name: 'checkoutStatus', type: 'text', admin: { hidden: true } },
      { name: 'attemptStatus', type: 'text', admin: { hidden: true } },
      { name: 'cartSnapshotHash', type: 'text', admin: { hidden: true } },
      { name: 'lastEventCreatedAt', type: 'date', admin: { hidden: true } },
    ],
  },
  initiatePayment: createBachsCheckout,
  async confirmOrder() {
    throw new Error('Bachs payments are confirmed by a verified webhook')
  },
  endpoints: [
    {
      method: 'post',
      path: '/webhooks',
      handler: handleBachsWebhook,
    },
  ],
})
