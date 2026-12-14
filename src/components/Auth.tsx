'use client'

import { useState } from 'react'
import { supabase } from '@/lib/supabase'

type Accent = 'blue' | 'purple'

const ACCENTS: Record<Accent, { button: string; link: string }> = {
  blue: {
    button: 'bg-blue-600 hover:bg-blue-700',
    link: 'text-blue-600',
  },
  purple: {
    button: 'bg-purple-600 hover:bg-purple-700',
    link: 'text-purple-600',
  },
}

// Passwordless sign-in: the user enters their email, Supabase emails a
// one-time code, and the user types it here. New emails get an account
// automatically, so sign-in and sign-up are the same flow. Existing
// accounts keep the same auth user id, so their data is unchanged.
export default function Auth({
  onAuth,
  title = 'Sign In',
  accent = 'blue',
  redirectPath = '/',
}: {
  onAuth: () => void
  title?: string
  accent?: Accent
  redirectPath?: string
}) {
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [step, setStep] = useState<'email' | 'code'>('email')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const colors = ACCENTS[accent]

  const sendCode = async () => {
    setLoading(true)
    setError('')
    setNotice('')
    try {
      const { error } = await supabase.auth.signInWithOtp({
        email: email.trim(),
        options: {
          shouldCreateUser: true,
          // If the email carries a sign-in link instead of a code,
          // clicking it brings the user back here signed in.
          emailRedirectTo:
            typeof window !== 'undefined'
              ? `${window.location.origin}${redirectPath}`
              : undefined,
        },
      })
      if (error) throw error
      setStep('code')
      setCode('')
      setNotice(`We sent a sign-in code to ${email.trim()}.`)
    } catch (err: any) {
      setError(err.message || 'Could not send the code. Please try again.')
    }
    setLoading(false)
  }

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    await sendCode()
  }

  const handleCodeSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setError('')
    try {
      const { error } = await supabase.auth.verifyOtp({
        email: email.trim(),
        token: code.trim(),
        type: 'email',
      })
      if (error) throw error
      onAuth()
    } catch (err: any) {
      setError(err.message || 'That code did not work. Please try again.')
    }
    setLoading(false)
  }

  const inputClass =
    'w-full p-2 border rounded bg-white dark:bg-gray-900 dark:border-gray-700'
  const buttonClass = `w-full px-4 py-2 text-white rounded disabled:opacity-50 ${colors.button}`

  return (
    <div className="max-w-sm mx-auto">
      <h2 className="text-xl font-semibold mb-4">{title}</h2>

      {step === 'email' ? (
        <form onSubmit={handleEmailSubmit} className="space-y-4">
          <div>
            <label className="block text-sm font-medium mb-1">Email</label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={inputClass}
              autoComplete="email"
              required
            />
          </div>

          {error && <p className="text-red-500 text-sm">{error}</p>}

          <button type="submit" disabled={loading} className={buttonClass}>
            {loading ? 'Sending...' : 'Email me a sign-in code'}
          </button>

          <p className="text-sm text-center text-gray-600 dark:text-gray-400">
            No password needed. New here? The same code creates your account.
          </p>
        </form>
      ) : (
        <form onSubmit={handleCodeSubmit} className="space-y-4">
          {notice && (
            <p className="text-sm text-gray-600 dark:text-gray-400">{notice}</p>
          )}

          <div>
            <label className="block text-sm font-medium mb-1">Sign-in code</label>
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              className={`${inputClass} tracking-widest text-center text-lg`}
              maxLength={10}
              minLength={6}
              required
              autoFocus
            />
          </div>

          {error && <p className="text-red-500 text-sm">{error}</p>}

          <button type="submit" disabled={loading} className={buttonClass}>
            {loading ? 'Checking...' : 'Sign In'}
          </button>

          <p className="text-xs text-center text-gray-500 dark:text-gray-400">
            If the email has a link instead of a code, just click the link.
          </p>

          <div className="flex justify-between text-sm">
            <button
              type="button"
              onClick={() => {
                setStep('email')
                setError('')
                setNotice('')
              }}
              className={`${colors.link} hover:underline`}
            >
              Use a different email
            </button>
            <button
              type="button"
              onClick={sendCode}
              disabled={loading}
              className={`${colors.link} hover:underline disabled:opacity-50`}
            >
              Send a new code
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
