import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Payload, PayloadRequest } from 'payload'
import type { CheckoutSessionResponse, WebhookEvent } from '@bachs/sdk'
import type { PaymentAdapter } from '@payloadcms/plugin-ecommerce/types'

import type { Cart, Order, Transaction } from '@/payload-types'
import {
  bachsAdapter,
  formatBachsAmountFromMinorUnits,
  processBachsWebhookEvent,
} from '@/lib/payments/bachs'
import { handleBachsWebhook } from '@/lib/payments/bachs'
import { getBachsCheckoutOrigin } from '@/lib/payments/bachsCheckoutConfig'

const checkout: CheckoutSessionResponse = {
  checkout_id: 'chk_test_1',
  status: 'completed',
  reference: 'order_test_1',
  amount: '29.00',
  currency: 'USD',
}

function createWebhookFixture() {
  const initialOrder = {
    id: 'order_test_1',
    amount: 2900,
    currency: 'USD',
    paymentStatus: 'pending',
    bachsReference: 'order_test_1',
    bachsCheckoutId: 'chk_test_1',
    items: [{ product: 'product_test_1', quantity: 1, unitPrice: 2900 }],
  } as Order
  const initialTransaction = {
    id: 'transaction_test_1',
    order: 'order_test_1',
    cart: 'cart_test_1',
    status: 'pending',
    bachs: {
      reference: 'order_test_1',
      checkoutId: 'chk_test_1',
      checkoutStatus: 'ready',
    },
  } as Transaction
  const initialCart = {
    id: 'cart_test_1',
    activeBachsTransaction: 'transaction_test_1',
  } as Cart & {
    activeBachsTransaction?: string | null
  }

  type State = {
    order: Order
    transaction: Transaction
    cart: typeof initialCart
    inventory: number
    events: Set<string>
  }

  let state: State = {
    order: initialOrder,
    transaction: initialTransaction,
    cart: initialCart,
    inventory: 3,
    events: new Set(),
  }
  const snapshots = new Map<string, State>()
  let transactionCounter = 0

  const payload = {
    create: vi.fn(
      async ({ collection, data }: { collection: string; data: Record<string, unknown> }) => {
        if (collection === 'bachs-webhook-events') {
          const eventID = data.eventID as string
          if (state.events.has(eventID)) {
            throw Object.assign(new Error('Duplicate event'), { code: 11000 })
          }
          state.events.add(eventID)
          return { id: eventID, ...data }
        }
        throw new Error(`Unexpected create for ${collection}`)
      },
    ),
    find: vi.fn(async ({ collection }: { collection: string }) => ({
      docs: collection === 'orders' ? [state.order] : [],
    })),
    findByID: vi.fn(async ({ collection }: { collection: string }) => {
      if (collection === 'orders') return state.order
      if (collection === 'transactions') return state.transaction
      if (collection === 'carts') return state.cart
      throw new Error(`Unexpected findByID for ${collection}`)
    }),
    update: vi.fn(
      async ({ collection, data }: { collection: string; data: Record<string, unknown> }) => {
        if (collection === 'carts' && 'status' in data) {
          throw new Error('Cart status is a virtual field and cannot be updated')
        }
        if (collection === 'orders') Object.assign(state.order, data)
        else if (collection === 'transactions') Object.assign(state.transaction, data)
        else if (collection === 'carts') Object.assign(state.cart, data)
        else throw new Error(`Unexpected update for ${collection}`)
        return {}
      },
    ),
    db: {
      beginTransaction: vi.fn(async () => {
        transactionCounter += 1
        const id = `database-transaction-${transactionCounter}`
        snapshots.set(
          id,
          structuredClone({ ...state, events: [...state.events] }) as unknown as State,
        )
        return id
      }),
      commitTransaction: vi.fn(async (id: string) => {
        snapshots.delete(id)
      }),
      rollbackTransaction: vi.fn(async (id: string) => {
        const snapshot = snapshots.get(id)
        if (snapshot) {
          state = {
            ...snapshot,
            events: new Set(snapshot.events as unknown as string[]),
          }
          snapshots.delete(id)
        }
      }),
      updateOne: vi.fn(
        async ({
          collection,
          data,
          where,
        }: {
          collection: string
          data: Record<string, any>
          where?: { and?: Array<Record<string, any>> }
        }) => {
          if (collection === 'products') {
            const adjustment = data.inventory.$inc
            if (adjustment < 0 && state.inventory < -adjustment) return null
            state.inventory += adjustment
          }
          if (collection === 'carts' && data.activeBachsTransaction === null) {
            const expectedTransactionID = where?.and?.[1]?.activeBachsTransaction?.equals
            if (state.cart.activeBachsTransaction !== expectedTransactionID) return null
            Object.assign(state.cart, data)
          }
          return {}
        },
      ),
    },
    jobs: {
      queue: vi.fn(async () => ({})),
    },
    logger: {
      error: vi.fn(),
      warn: vi.fn(),
    },
  }

  const req = { payload } as unknown as PayloadRequest

  return {
    get state() {
      return state
    },
    payload: payload as unknown as Payload,
    req,
    mocks: payload,
  }
}

function webhookEvent(
  type: string,
  id: string,
  createdAt: string,
  data: Record<string, unknown> = {},
): WebhookEvent {
  return {
    id,
    type,
    created_at: createdAt,
    organization_id: 'acct_test_1',
    data: { checkout_id: checkout.checkout_id, reference: checkout.reference, ...data },
  }
}

describe('Bachs checkout amounts', () => {
  it('accepts the Bachs sandbox and live checkout origins only', () => {
    expect(getBachsCheckoutOrigin('https://sandbox-checkout.bachs.io/c/test')).toBe(
      'https://sandbox-checkout.bachs.io',
    )
    expect(getBachsCheckoutOrigin('https://checkout.bachs.io/c/test')).toBe(
      'https://checkout.bachs.io',
    )
    expect(getBachsCheckoutOrigin('https://evil.example/c/test')).toBeUndefined()
    expect(getBachsCheckoutOrigin('http://checkout.bachs.io/c/test')).toBeUndefined()
  })

  it('formats the locally calculated total as a two-decimal amount string', () => {
    expect(formatBachsAmountFromMinorUnits(2900)).toBe('29.00')
    expect(formatBachsAmountFromMinorUnits(2950)).toBe('29.50')
    expect(formatBachsAmountFromMinorUnits(290000)).toBe('2900.00')
    expect(() => formatBachsAmountFromMinorUnits(0)).toThrow('Cart total must be a positive amount')
    expect(() => formatBachsAmountFromMinorUnits(29.5)).toThrow(
      'Cart total must be a positive amount',
    )
  })
})

describe('Bachs webhook processing', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('marks an order paid once, deduplicates events, and ignores a late failed event', async () => {
    const fixture = createWebhookFixture()
    const tx = fixture.state.transaction
    const failed = webhookEvent('collection.failed', 'evt_failed_1', '2026-12-15T08:00:00.000Z')
    const success = webhookEvent(
      'checkout.completed',
      'evt_completed_1',
      '2026-12-15T08:01:00.000Z',
    )

    await processBachsWebhookEvent({
      event: failed,
      payload: fixture.payload,
      req: fixture.req,
      transaction: tx,
    })
    expect(fixture.state.order.paymentAttemptStatus).toBe('failed')

    const completedResponse = await processBachsWebhookEvent({
      checkout,
      event: success,
      payload: fixture.payload,
      req: fixture.req,
      transaction: tx,
    })
    expect(completedResponse.status).toBe(200)
    expect(fixture.state.order.paymentStatus).toBe('paid')
    expect(fixture.state.order.paymentAttemptStatus).toBeNull()
    expect(fixture.state.inventory).toBe(2)
    expect(fixture.state.cart.items).toEqual([])
    expect(fixture.state.cart.purchasedAt).toBeDefined()
    expect(fixture.state.cart.activeBachsTransaction).toBeNull()
    expect(
      fixture.mocks.update.mock.calls.some(
        ([args]) => args.collection === 'carts' && 'status' in args.data,
      ),
    ).toBe(false)
    expect(fixture.mocks.jobs.queue).toHaveBeenCalledTimes(1)

    await processBachsWebhookEvent({
      checkout,
      event: success,
      payload: fixture.payload,
      req: fixture.req,
      transaction: tx,
    })
    await processBachsWebhookEvent({
      event: webhookEvent('collection.failed', 'evt_failed_late', '2026-12-15T07:59:00.000Z'),
      payload: fixture.payload,
      req: fixture.req,
      transaction: tx,
    })

    expect(fixture.state.order.paymentStatus).toBe('paid')
    expect(fixture.state.order.paymentAttemptStatus).toBeNull()
    expect(fixture.state.inventory).toBe(2)
    expect(fixture.mocks.jobs.queue).toHaveBeenCalledTimes(1)
  })

  it('holds an amount mismatch for review without decrementing inventory', async () => {
    const fixture = createWebhookFixture()

    await processBachsWebhookEvent({
      checkout: { ...checkout, amount: '28.99' },
      event: webhookEvent('collection.succeeded', 'evt_mismatch_1', '2026-12-15T08:01:00.000Z'),
      payload: fixture.payload,
      req: fixture.req,
      transaction: fixture.state.transaction,
    })

    expect(fixture.state.order.paymentStatus).toBe('review')
    expect(fixture.state.inventory).toBe(3)
    expect(fixture.mocks.jobs.queue).not.toHaveBeenCalled()
  })

  it('holds a completed payment for review when inventory is no longer available', async () => {
    const fixture = createWebhookFixture()
    fixture.state.inventory = 0

    await processBachsWebhookEvent({
      checkout,
      event: webhookEvent('collection.succeeded', 'evt_inventory_1', '2026-12-15T08:01:00.000Z'),
      payload: fixture.payload,
      req: fixture.req,
      transaction: fixture.state.transaction,
    })

    expect(fixture.state.order.paymentStatus).toBe('review')
    expect(fixture.state.order.bachsReviewReason).toBe('insufficient_inventory_after_payment')
    expect(fixture.state.transaction.status).toBe('succeeded')
    expect(fixture.state.inventory).toBe(0)
    expect(fixture.mocks.jobs.queue).not.toHaveBeenCalled()
  })

  it('does not clear a newer cart checkout when an older session completes', async () => {
    const fixture = createWebhookFixture()
    fixture.state.cart.activeBachsTransaction = 'transaction_newer'
    fixture.state.cart.items = [{ product: 'product_test_2', quantity: 1 }] as Cart['items']
    fixture.state.cart.subtotal = 5000

    await processBachsWebhookEvent({
      checkout,
      event: webhookEvent('collection.succeeded', 'evt_old_checkout_1', '2026-12-15T08:01:00.000Z'),
      payload: fixture.payload,
      req: fixture.req,
      transaction: fixture.state.transaction,
    })

    expect(fixture.state.order.paymentStatus).toBe('paid')
    expect(fixture.state.inventory).toBe(2)
    expect(fixture.state.cart.activeBachsTransaction).toBe('transaction_newer')
    expect(fixture.state.cart.items).toEqual([{ product: 'product_test_2', quantity: 1 }])
    expect(fixture.state.cart.subtotal).toBe(5000)
    expect(fixture.state.cart.purchasedAt).toBeUndefined()
  })

  it('retries a successful event when its local order records are not available yet', async () => {
    const fixture = createWebhookFixture()
    fixture.mocks.find.mockResolvedValue({ docs: [] })

    const response = await processBachsWebhookEvent({
      checkout,
      event: webhookEvent('checkout.completed', 'evt_missing_order_1', '2026-12-15T08:01:00.000Z'),
      payload: fixture.payload,
      req: fixture.req,
    })

    expect(response.status).toBe(503)
    expect(fixture.mocks.create).not.toHaveBeenCalled()
    expect(fixture.mocks.db.beginTransaction).not.toHaveBeenCalled()
  })

  it('rolls back failed processing so a redelivery can finish the order', async () => {
    const fixture = createWebhookFixture()
    const event = webhookEvent('collection.succeeded', 'evt_retry_1', '2026-12-15T08:01:00.000Z')
    fixture.mocks.jobs.queue.mockRejectedValueOnce(new Error('Queue unavailable'))

    await expect(
      processBachsWebhookEvent({
        checkout,
        event,
        payload: fixture.payload,
        req: fixture.req,
        transaction: fixture.state.transaction,
      }),
    ).rejects.toThrow('Queue unavailable')

    expect(fixture.state.order.paymentStatus).toBe('pending')
    expect(fixture.state.inventory).toBe(3)
    expect(fixture.state.events.has(event.id)).toBe(false)

    await processBachsWebhookEvent({
      checkout,
      event,
      payload: fixture.payload,
      req: fixture.req,
      transaction: fixture.state.transaction,
    })
    expect(fixture.state.order.paymentStatus).toBe('paid')
    expect(fixture.state.inventory).toBe(2)
  })

  it('rejects invalid webhook signatures before handling the event', async () => {
    vi.stubEnv('BACHS_WEBHOOK_SECRET', 'test-webhook-secret')
    const request = new Request('https://store.example/api/payments/bachs/webhooks', {
      method: 'POST',
      body: JSON.stringify({ id: 'evt_bad', type: 'checkout.completed' }),
      headers: {
        'X-Bachs-Signature-V2': `t=${Math.floor(Date.now() / 1000)},v1=invalid`,
      },
    })

    const response = await handleBachsWebhook(request as unknown as PayloadRequest)
    expect(response.status).toBe(400)
  })
})

describe('uncertain Bachs checkout writes', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('blocks a second checkout write after the first write has an unknown outcome', async () => {
    vi.stubEnv('BACHS_API_KEY', 'sk_sandbox_test')
    const cart = {
      id: 'cart_test_2',
      currency: 'USD',
      items: [{ product: 'product_test_2', quantity: 1 }],
    } as Cart & { activeBachsTransaction?: string | null }
    let order: Order | undefined
    let transaction: Transaction | undefined
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw new TypeError('Network disconnected')
    })
    vi.stubGlobal('fetch', fetch)

    const payload = {
      findByID: vi.fn(async ({ collection }: { collection: string }) => {
        if (collection === 'products') return { priceInUSD: 2900, costPriceInUSD: 0 }
        if (collection === 'carts') return cart
        if (collection === 'orders') return order
        throw new Error(`Unexpected findByID for ${collection}`)
      }),
      find: vi.fn(async ({ collection }: { collection: string }) => ({
        docs: collection === 'transactions' && transaction ? [transaction] : [],
      })),
      create: vi.fn(
        async ({ collection, data }: { collection: string; data: Record<string, unknown> }) => {
          if (collection === 'orders') {
            order = { id: 'order_test_2', accessToken: 'guest-token', ...data } as unknown as Order
            return order
          }
          transaction = {
            id: 'transaction_test_2',
            ...data,
          } as unknown as Transaction
          return transaction
        },
      ),
      update: vi.fn(
        async ({ collection, data }: { collection: string; data: Record<string, any> }) => {
          if (collection === 'orders' && order) Object.assign(order, data)
          if (collection === 'transactions' && transaction) Object.assign(transaction, data)
          return {}
        },
      ),
      delete: vi.fn(async () => ({})),
      db: {
        updateOne: vi.fn(async () => {
          cart.activeBachsTransaction = transaction?.id
          return {}
        }),
      },
      logger: { error: vi.fn(), warn: vi.fn() },
    }
    const req = { payload } as unknown as PayloadRequest
    const adapter = bachsAdapter()
    const initiatePayment = adapter.initiatePayment as NonNullable<
      PaymentAdapter['initiatePayment']
    >
    const args = {
      data: {
        cart,
        currency: 'USD',
        customerEmail: 'customer@example.com',
        billingAddress: { firstName: 'Test', lastName: 'Customer' },
      },
      req,
      transactionsSlug: 'transactions',
    } as unknown as Parameters<typeof initiatePayment>[0]

    await expect(initiatePayment(args)).rejects.toThrow('unknown outcome')
    expect(transaction?.bachs?.checkoutStatus).toBe('reconciliation_required')
    expect(cart.activeBachsTransaction).toBe(transaction?.id)
    expect(fetch).toHaveBeenCalledTimes(1)
    const createCheckoutRequest = fetch.mock.calls[0]?.[1]
    expect(createCheckoutRequest?.body).toContain('"amount":"29.00"')
    expect(order?.amount).toBe(2900)
    expect(transaction?.amount).toBe(2900)

    await expect(initiatePayment(args)).rejects.toThrow('being reconciled')
    expect(fetch).toHaveBeenCalledTimes(1)

    if (order) order.paymentStatus = 'review'
    await expect(initiatePayment(args)).rejects.toThrow('under review')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('replaces an open checkout when its cart snapshot has changed', async () => {
    vi.stubEnv('BACHS_API_KEY', 'sk_sandbox_test')
    const cart = {
      id: 'cart_test_changed',
      currency: 'USD',
      items: [{ product: 'product_test_changed', quantity: 2 }],
      subtotal: 5800,
      activeBachsTransaction: 'transaction_old',
    } as Cart & { activeBachsTransaction?: string | null }
    const orders = new Map<string, Order>([
      [
        'order_old',
        {
          id: 'order_old',
          amount: 2900,
          currency: 'USD',
          paymentStatus: 'pending',
          bachsReference: 'order_old',
          bachsCheckoutId: 'chk_old',
          items: [{ product: 'product_test_changed', quantity: 1, unitPrice: 2900 }],
        } as Order,
      ],
    ])
    const transactions = new Map<string, Transaction>([
      [
        'transaction_old',
        {
          id: 'transaction_old',
          order: 'order_old',
          cart: cart.id,
          status: 'pending',
          bachs: {
            reference: 'order_old',
            checkoutId: 'chk_old',
            checkoutUrl: 'https://checkout.bachs.io/c/old',
            checkoutStatus: 'ready',
            cartSnapshotHash: 'old-cart-snapshot',
          },
        } as Transaction,
      ],
    ])
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString()
      requests.push({ url, init })
      if (url.endsWith('/v1/checkout-sessions/chk_old')) {
        return Response.json({
          checkout_id: 'chk_old',
          status: 'open',
          reference: 'order_old',
          amount: '29.00',
          currency: 'USD',
        })
      }
      if (url.endsWith('/v1/checkout-sessions') && init?.method === 'POST') {
        return Response.json({
          checkout_id: 'chk_new',
          checkout_url: 'https://sandbox-checkout.bachs.io/c/new',
          status: 'open',
          expires_at: '2026-12-17T12:00:00.000Z',
          created_at: '2026-12-17T11:00:00.000Z',
          reference: 'order_new_1',
        })
      }
      throw new Error(`Unexpected Bachs request: ${url}`)
    })
    vi.stubGlobal('fetch', fetch)

    let orderCounter = 0
    let transactionCounter = 0
    const payload = {
      findByID: vi.fn(async ({ collection, id }: { collection: string; id: string }) => {
        if (collection === 'products') return { priceInUSD: 2900, costPriceInUSD: 0 }
        if (collection === 'carts') return cart
        if (collection === 'orders') {
          const order = orders.get(id)
          if (!order) throw new Error(`Unknown order ${id}`)
          return order
        }
        throw new Error(`Unexpected findByID for ${collection}`)
      }),
      find: vi.fn(async ({ collection, where }: { collection: string; where: any }) => {
        if (collection !== 'transactions') return { docs: [] }
        const transactionID = where.id?.equals
        const transaction = transactions.get(transactionID)
        return { docs: transaction ? [transaction] : [] }
      }),
      create: vi.fn(
        async ({ collection, data }: { collection: string; data: Record<string, any> }) => {
          if (collection === 'orders') {
            orderCounter += 1
            const order = {
              id: `order_new_${orderCounter}`,
              accessToken: 'guest-token',
              ...data,
            } as unknown as Order
            orders.set(order.id, order)
            return order
          }
          if (collection === 'transactions') {
            transactionCounter += 1
            const transaction = {
              id: `transaction_new_${transactionCounter}`,
              ...data,
            } as unknown as Transaction
            transactions.set(transaction.id, transaction)
            return transaction
          }
          throw new Error(`Unexpected create for ${collection}`)
        },
      ),
      update: vi.fn(
        async ({
          collection,
          id,
          data,
        }: {
          collection: string
          id: string
          data: Record<string, any>
        }) => {
          const doc =
            collection === 'orders'
              ? orders.get(id)
              : collection === 'transactions'
                ? transactions.get(id)
                : undefined
          if (!doc) throw new Error(`Unexpected update for ${collection}:${id}`)
          Object.assign(doc, data)
          return doc
        },
      ),
      delete: vi.fn(async () => ({})),
      db: {
        updateOne: vi.fn(
          async ({
            collection,
            data,
            where,
          }: {
            collection: string
            data: Record<string, any>
            where?: { and?: Array<Record<string, any>> }
          }) => {
            if (collection !== 'carts') throw new Error(`Unexpected updateOne for ${collection}`)
            const expectedTransactionID = where?.and?.[1]?.activeBachsTransaction?.equals
            if (data.activeBachsTransaction === null) {
              if (cart.activeBachsTransaction !== expectedTransactionID) return null
              cart.activeBachsTransaction = null
              return cart
            }
            if (cart.activeBachsTransaction !== null) return null
            cart.activeBachsTransaction = data.activeBachsTransaction
            return cart
          },
        ),
      },
      logger: { error: vi.fn(), warn: vi.fn() },
    }
    const req = { payload } as unknown as PayloadRequest
    const adapter = bachsAdapter()
    const initiatePayment = adapter.initiatePayment as NonNullable<
      PaymentAdapter['initiatePayment']
    >

    const result = await initiatePayment({
      data: {
        cart,
        currency: 'USD',
        customerEmail: 'customer@example.com',
        billingAddress: { firstName: 'Test', lastName: 'Customer' },
      },
      req,
      transactionsSlug: 'transactions',
    } as unknown as Parameters<typeof initiatePayment>[0])

    expect(result.orderID).toBe('order_new_1')
    expect(result.checkoutID).toBe('chk_new')
    expect(transactions.get('transaction_old')?.bachs?.checkoutStatus).toBe('superseded')
    expect(cart.activeBachsTransaction).toBe('transaction_new_1')
    expect(requests.map(({ url }) => url)).toEqual([
      expect.stringContaining('/v1/checkout-sessions/chk_old'),
      expect.stringContaining('/v1/checkout-sessions'),
    ])
    const createRequest = requests[1]?.init
    expect(createRequest?.body).toContain('"amount":"58.00"')
  })
})
