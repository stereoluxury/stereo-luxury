'use client'

import { Media } from '@/components/Media'
import { Message } from '@/components/Message'
import { Price } from '@/components/Price'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useAuth } from '@/providers/Auth'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import React, { useCallback, useEffect, useState } from 'react'

import { AddressItem } from '@/components/addresses/AddressItem'
import { CreateAddressModal } from '@/components/addresses/CreateAddressModal'
import { CheckoutAddresses } from '@/components/checkout/CheckoutAddresses'
import { FormItem } from '@/components/forms/FormItem'
import { getBachsCheckoutOrigin } from '@/lib/payments/bachsCheckoutConfig'
import { Checkbox } from '@/components/ui/checkbox'
import { Address } from '@/payload-types'
import { useAddresses, useCart, usePayments } from '@payloadcms/plugin-ecommerce/client/react'
import { toast } from 'sonner'

type BachsCheckoutEvent = {
  type: string
  data: Record<string, unknown>
}

type BachsOverlay = {
  Initialize: (options?: { baseUrl?: string }) => void
  Checkout: {
    open: (args: {
      checkoutUrl: string
      onEvent?: (event: BachsCheckoutEvent) => void
    }) => Promise<void>
  }
}

declare global {
  interface Window {
    Bachs?: BachsOverlay
    __bachsCheckoutOrigin?: string
  }
}

const bachsScriptPromises = new Map<string, Promise<BachsOverlay>>()

function loadBachsForCheckout(checkoutURL: string): Promise<BachsOverlay> {
  const origin = getBachsCheckoutOrigin(checkoutURL)
  if (!origin) throw new Error('Bachs returned an unsupported checkout URL.')
  if (window.Bachs && window.__bachsCheckoutOrigin === origin) {
    return Promise.resolve(window.Bachs)
  }
  if (window.Bachs && !window.__bachsCheckoutOrigin) {
    window.Bachs.Initialize({ baseUrl: origin })
    window.__bachsCheckoutOrigin = origin
    return Promise.resolve(window.Bachs)
  }
  if (window.Bachs) {
    return Promise.reject(
      new Error('Bachs checkout is already initialized for another environment.'),
    )
  }

  const existingPromise = bachsScriptPromises.get(origin)
  if (existingPromise) return existingPromise

  const scriptPromise = new Promise<BachsOverlay>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = `${origin}/bachs.js`
    script.async = true
    script.onload = () => {
      if (!window.Bachs) {
        script.remove()
        reject(new Error('Secure checkout could not be loaded. Please refresh the page.'))
        return
      }

      try {
        window.Bachs.Initialize({ baseUrl: origin })
        window.__bachsCheckoutOrigin = origin
        resolve(window.Bachs)
      } catch (error) {
        script.remove()
        reject(error)
      }
    }
    script.onerror = () => {
      script.remove()
      reject(new Error('Secure checkout could not be loaded. Please refresh the page.'))
    }
    document.head.appendChild(script)
  })

  bachsScriptPromises.set(origin, scriptPromise)
  void scriptPromise.catch(() => bachsScriptPromises.delete(origin))
  return scriptPromise
}

type BachsCheckoutData = {
  checkoutURL?: string
  orderID: string
  accessToken?: string
  alreadyCompleted?: boolean
}

function isOutOfStockError(error: unknown): boolean {
  if (!(error instanceof Error)) return false

  try {
    const errorData: unknown = JSON.parse(error.message)
    return (
      typeof errorData === 'object' &&
      errorData !== null &&
      'cause' in errorData &&
      typeof errorData.cause === 'object' &&
      errorData.cause !== null &&
      'code' in errorData.cause &&
      errorData.cause.code === 'OutOfStock'
    )
  } catch {
    return false
  }
}

export const CheckoutPage: React.FC = () => {
  const router = useRouter()
  const { user } = useAuth()
  const { cart } = useCart()
  const [error, setError] = useState<null | string>(null)
  /**
   * State to manage the email input for guest checkout.
   */
  const [email, setEmail] = useState('')
  const [emailEditable, setEmailEditable] = useState(true)
  const [checkoutData, setCheckoutData] = useState<BachsCheckoutData | null>(null)
  const [orderURL, setOrderURL] = useState<string | null>(null)
  const [checkoutStatusMessage, setCheckoutStatusMessage] = useState<string | null>(null)
  const { initiatePayment } = usePayments()
  const [isStartingCheckout, setIsStartingCheckout] = useState(false)
  const [isCheckoutOpen, setIsCheckoutOpen] = useState(false)
  const { addresses } = useAddresses()
  const [shippingAddress, setShippingAddress] = useState<Partial<Address>>()
  const [billingAddress, setBillingAddress] = useState<Partial<Address>>()
  const [billingAddressSameAsShipping, setBillingAddressSameAsShipping] = useState(true)

  const cartIsEmpty = !cart || !cart.items || !cart.items.length

  const canGoToPayment = Boolean(
    (email || user) && billingAddress && (billingAddressSameAsShipping || shippingAddress),
  )

  // On initial load wait for addresses to be loaded and check to see if we can prefill a default one
  useEffect(() => {
    if (!shippingAddress) {
      if (addresses && addresses.length > 0) {
        const defaultAddress = addresses[0]
        if (defaultAddress) {
          setBillingAddress(defaultAddress)
        }
      }
    }
  }, [addresses])

  useEffect(() => {
    return () => {
      setShippingAddress(undefined)
      setBillingAddress(undefined)
      setBillingAddressSameAsShipping(true)
      setEmail('')
      setEmailEditable(true)
    }
  }, [])

  const makeOrderURL = useCallback(
    (result: BachsCheckoutData) => {
      const params = new URLSearchParams()
      const customerEmail = user?.email || email
      if (customerEmail) params.set('email', customerEmail)
      if (result.accessToken) params.set('accessToken', result.accessToken)
      const search = params.toString()
      return `/orders/${encodeURIComponent(result.orderID)}${search ? `?${search}` : ''}`
    },
    [email, user?.email],
  )

  const openCheckout = useCallback(
    async (checkout: BachsCheckoutData) => {
      if (checkout.alreadyCompleted) {
        setOrderURL(makeOrderURL(checkout))
        setCheckoutStatusMessage('Payment received. The order status will update when confirmed.')
        return
      }

      if (!checkout.checkoutURL) {
        throw new Error('Secure checkout is unavailable. Please refresh the page and try again.')
      }

      const bachs = await loadBachsForCheckout(checkout.checkoutURL)
      setIsCheckoutOpen(true)

      await bachs.Checkout.open({
        checkoutUrl: checkout.checkoutURL,
        onEvent: (event) => {
          if (event.type === 'checkout.ready' || event.type === 'checkout.opened') {
            setIsCheckoutOpen(true)
          } else if (event.type === 'checkout.completed') {
            setCheckoutStatusMessage(
              'Payment received. Your order will be confirmed by our payment service.',
            )
            const orderURL = makeOrderURL(checkout)
            setOrderURL(orderURL)
            router.replace(orderURL)
          } else if (event.type === 'checkout.failed') {
            setCheckoutStatusMessage(
              'This payment attempt was unsuccessful. You can try another payment method.',
            )
          } else if (event.type === 'checkout.expired') {
            setCheckoutData(null)
            setCheckoutStatusMessage('This checkout expired. Start a new checkout to try again.')
            setIsCheckoutOpen(false)
          } else if (event.type === 'checkout.closed') {
            setIsCheckoutOpen(false)
          } else if (event.type === 'checkout.error') {
            setError('Secure checkout could not be opened. Please try again.')
            setIsCheckoutOpen(false)
          }
        },
      })
    },
    [makeOrderURL, router],
  )

  const initiateBachsCheckout = useCallback(async () => {
    setError(null)
    setCheckoutStatusMessage(null)
    setCheckoutData(null)
    setIsStartingCheckout(true)

    try {
      const result = (await initiatePayment('bachs', {
        additionalData: {
          ...(email || user?.email ? { customerEmail: email || user?.email } : {}),
          billingAddress,
          shippingAddress: billingAddressSameAsShipping ? billingAddress : shippingAddress,
        },
      })) as Record<string, unknown>

      if (
        typeof result.orderID !== 'string' ||
        (result.checkoutURL !== undefined && typeof result.checkoutURL !== 'string') ||
        (result.accessToken !== undefined && typeof result.accessToken !== 'string') ||
        (result.alreadyCompleted !== undefined && typeof result.alreadyCompleted !== 'boolean')
      ) {
        throw new Error('The payment service returned an invalid checkout response.')
      }

      const checkout: BachsCheckoutData = {
        orderID: result.orderID,
        ...(typeof result.checkoutURL === 'string' ? { checkoutURL: result.checkoutURL } : {}),
        ...(typeof result.accessToken === 'string' ? { accessToken: result.accessToken } : {}),
        ...(typeof result.alreadyCompleted === 'boolean'
          ? { alreadyCompleted: result.alreadyCompleted }
          : {}),
      }
      setCheckoutData(checkout)
      await openCheckout(checkout)
    } catch (error) {
      const errorMessage = isOutOfStockError(error)
        ? 'One or more items in your cart are out of stock.'
        : error instanceof Error
          ? error.message
          : 'An error occurred while starting checkout.'

      setError(errorMessage)
      toast.error(errorMessage)
    } finally {
      setIsStartingCheckout(false)
    }
  }, [
    billingAddress,
    billingAddressSameAsShipping,
    email,
    initiatePayment,
    openCheckout,
    shippingAddress,
    user?.email,
  ])

  if (cartIsEmpty) {
    return (
      <div className="prose dark:prose-invert py-12 w-full items-center">
        <p>Your cart is empty.</p>
        <Link href="/search">Continue shopping?</Link>
      </div>
    )
  }

  return (
    <div className="flex flex-col items-stretch justify-stretch my-8 md:flex-row grow gap-10 md:gap-6 lg:gap-8 uppercase">
      <div className="basis-full lg:basis-2/3 flex flex-col gap-8 justify-stretch">
        <h2 className="font-medium text-3xl font-anton">Contact</h2>
        {!user && (
          <div className=" bg-accent dark:bg-black p-4 w-full flex items-center">
            <div className="prose dark:prose-invert">
              <Button
                asChild
                className="no-underline text-inherit rounded-none transition-all duration-300"
                variant="outline"
              >
                <Link href="/login">Log in</Link>
              </Button>
              <p className="mt-3">
                <span className="mx-2">or</span>
                <Link
                  className="hover:text-primary-foreground transition-all duration-300"
                  href="/create-account"
                >
                  create an account
                </Link>
              </p>
            </div>
          </div>
        )}
        {user ? (
          <div className="bg-accent dark:bg-card tracking-widest p-4 ">
            <div>
              <p>{user.email}</p>{' '}
              <p>
                Not you?{' '}
                <Link className="underline hover:text-primary-foreground" href="/logout">
                  Log out
                </Link>
              </p>
            </div>
          </div>
        ) : (
          <div className="bg-accent dark:bg-black tracking-widest p-4 ">
            <div>
              <p className="mb-4">Enter your email to checkout as a guest.</p>

              <FormItem className="mb-6">
                <Label htmlFor="email">Email Address</Label>
                <Input
                  disabled={!emailEditable}
                  id="email"
                  name="email"
                  className="rounded-none"
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  type="email"
                />
              </FormItem>

              <Button
                disabled={!email || !emailEditable}
                onClick={(e) => {
                  e.preventDefault()
                  setEmailEditable(false)
                }}
                className="group relative isolate overflow-hidden rounded-none border-primary-foreground bg-primary-foreground py-5 font-medium tracking-widest text-white transition-colors duration-300 ease-out hover:text-black"
                variant="default"
              >
                <span
                  aria-hidden
                  className="absolute inset-0 -z-10 origin-bottom scale-y-0 bg-primary transition-transform duration-300 ease-out group-hover:scale-y-100"
                />
                Continue as guest
              </Button>
            </div>
          </div>
        )}

        <h2 className="font-medium text-3xl font-anton">Address</h2>

        {billingAddress ? (
          <div>
            <AddressItem
              actions={
                <Button
                  variant={'outline'}
                  disabled={Boolean(checkoutData)}
                  className="rounded-none"
                  onClick={(e) => {
                    e.preventDefault()
                    setBillingAddress(undefined)
                  }}
                >
                  Remove
                </Button>
              }
              address={billingAddress}
            />
          </div>
        ) : user ? (
          <CheckoutAddresses heading="Billing address" setAddress={setBillingAddress} />
        ) : (
          <CreateAddressModal
            disabled={!email || Boolean(emailEditable)}
            callback={(address) => {
              setBillingAddress(address)
            }}
            skipSubmission={true}
          />
        )}

        <div className="flex gap-4 items-center group">
          <Checkbox
            id="shippingTheSameAsBilling"
            checked={billingAddressSameAsShipping}
            className="rounded-none group-hover:cursor-pointer"
            disabled={Boolean(checkoutData || (!user && (!email || Boolean(emailEditable))))}
            onCheckedChange={(state) => {
              setBillingAddressSameAsShipping(state as boolean)
            }}
          />
          <Label className="group-hover:cursor-pointer" htmlFor="shippingTheSameAsBilling">
            Shipping is the same as billing
          </Label>
        </div>

        {!billingAddressSameAsShipping && (
          <>
            {shippingAddress ? (
              <div>
                <AddressItem
                  actions={
                    <Button
                      variant={'outline'}
                      disabled={Boolean(checkoutData)}
                      onClick={(e) => {
                        e.preventDefault()
                        setShippingAddress(undefined)
                      }}
                    >
                      Remove
                    </Button>
                  }
                  address={shippingAddress}
                />
              </div>
            ) : user ? (
              <CheckoutAddresses
                heading="Shipping address"
                description="Please select a shipping address."
                setAddress={setShippingAddress}
              />
            ) : (
              <CreateAddressModal
                callback={(address) => {
                  setShippingAddress(address)
                }}
                disabled={!email || Boolean(emailEditable)}
                skipSubmission={true}
              />
            )}
          </>
        )}

        {!orderURL && (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  disabled={!canGoToPayment || isStartingCheckout || isCheckoutOpen}
                  onClick={(e) => {
                    e.preventDefault()
                    void initiateBachsCheckout()
                  }}
                  className="self-start group relative isolate overflow-hidden rounded-none border-primary-foreground bg-primary-foreground py-5 font-medium tracking-widest text-white transition-colors duration-300 ease-out hover:text-black"
                >
                  <span
                    aria-hidden
                    className="absolute inset-0 -z-10 origin-bottom scale-y-0 bg-primary transition-transform duration-300 ease-out group-hover:scale-y-100"
                  />
                  {isStartingCheckout
                    ? 'Preparing checkout'
                    : checkoutData
                      ? 'Continue to payment'
                      : 'Pay with Bachs'}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>Bachs secure checkout opens in an overlay on this page.</p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}

        {error && (
          <div className="my-8">
            <Message error={error} />
          </div>
        )}

        {checkoutStatusMessage && <p role="status">{checkoutStatusMessage}</p>}
        {orderURL && (
          <Button asChild variant="outline" className="self-start rounded-none">
            <Link href={orderURL}>View order status</Link>
          </Button>
        )}
        {checkoutData && !orderURL && (
          <Button asChild variant="outline" className="self-start rounded-none">
            <Link href={makeOrderURL(checkoutData)}>View order status</Link>
          </Button>
        )}
      </div>

      {!cartIsEmpty && (
        <div className="basis-full lg:basis-1/3 lg:pl-8 p-8 border-none bg-primary/5 flex flex-col gap-8">
          <h2 className="text-3xl font-medium font-anton">Your cart</h2>
          {cart?.items?.map((item, index) => {
            if (typeof item.product === 'object' && item.product) {
              const {
                product,
                product: { id, meta, title, gallery },
                quantity,
                variant,
              } = item

              if (!quantity) return null

              let image = gallery?.[0]?.image || meta?.image
              let price = product?.priceInUSD

              const isVariant = Boolean(variant) && typeof variant === 'object'

              if (isVariant) {
                price = variant?.priceInUSD

                const imageVariant = product.gallery?.find(
                  (item: NonNullable<typeof product.gallery>[number]) => {
                    if (!item.variantOption) return false
                    const variantOptionID =
                      typeof item.variantOption === 'object'
                        ? item.variantOption.id
                        : item.variantOption

                    const hasMatch = variant?.options?.some(
                      (option: NonNullable<NonNullable<typeof variant>['options']>[number]) => {
                        if (typeof option === 'object') return option.id === variantOptionID
                        else return option === variantOptionID
                      },
                    )

                    return hasMatch
                  },
                )

                if (imageVariant && typeof imageVariant.image !== 'string') {
                  image = imageVariant.image
                }
              }

              return (
                <div className="flex items-start gap-4 tracking-widest" key={index}>
                  <div className="flex items-stretch justify-stretch h-20 w-20 p-2 border">
                    <div className="relative w-full h-full">
                      {image && typeof image !== 'string' && (
                        <Media className="" fill imgClassName="rounded-none" resource={image} />
                      )}
                    </div>
                  </div>
                  <div className="flex grow justify-between items-center">
                    <div className="flex flex-col gap-1">
                      <p className="font-medium text-lg">{title}</p>
                      {variant && typeof variant === 'object' && (
                        <p className="text-sm font-archivo text-primary/50 tracking-widest">
                          {variant.options
                            ?.map(
                              (
                                option: NonNullable<NonNullable<typeof variant>['options']>[number],
                              ) => {
                                if (typeof option === 'object') return option.label
                                return null
                              },
                            )
                            .join(', ')}
                        </p>
                      )}
                      <div>
                        {'x'}
                        {quantity}
                      </div>
                    </div>

                    {typeof price === 'number' && <Price amount={price} />}
                  </div>
                </div>
              )
            }
            return null
          })}
          <div className="flex flex-col gap-8 tracking-widest mt-auto">
            <hr />
            <div className="flex justify-between items-center gap-2">
              <span className="uppercase">Total</span>{' '}
              <Price className="text-3xl font-medium" amount={cart.subtotal || 0} />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
