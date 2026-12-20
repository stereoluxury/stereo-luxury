export const BACHS_CHECKOUT_ORIGINS = [
  'https://checkout.bachs.io',
  'https://sandbox-checkout.bachs.io',
] as const

export function getBachsCheckoutOrigin(checkoutURL: string): string | undefined {
  try {
    const url = new URL(checkoutURL)
    if (
      url.protocol === 'https:' &&
      BACHS_CHECKOUT_ORIGINS.some((origin) => origin === url.origin)
    ) {
      return url.origin
    }
  } catch {
    return undefined
  }

  return undefined
}
