'use client'

import { useAuth } from '@/providers/Auth'
import { useEcommerce } from '@payloadcms/plugin-ecommerce/client/react'
import Link from 'next/link'
import React, { Fragment, useEffect, useState } from 'react'

export const LogoutPage: React.FC = () => {
  const { logout } = useAuth()
  const { onLogout } = useEcommerce()
  const [success, setSuccess] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    const performLogout = async () => {
      try {
        await logout()
        onLogout()
        setSuccess('Logged out successfully.')
      } catch (_) {
        setError('You are already logged out.')
      }
    }

    void performLogout()
  }, [logout, onLogout])

  return (
    <Fragment>
      {(error || success) && (
        <div className="prose dark:prose-invert uppercase">
          <h1 className="font-anton text-primary-foreground">{error || success}</h1>
          <p className="tracking-widest">
            What would you like to do next?
            <Fragment>
              {' '}
              <Link href="/shop/new">Click here</Link>
              {` to shop.`}
            </Fragment>
            {` To log back in, `}
            <Link href="/login">click here</Link>.
          </p>
        </div>
      )}
    </Fragment>
  )
}
