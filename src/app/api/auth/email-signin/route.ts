import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'

// Beta sign-in: type an email and you're in. No password, no email sent.
// The server uses the Supabase service role key (server-only, never sent to
// the browser) to find or create the account and mint a one-time sign-in
// token. The browser trades that token for a normal session with verifyOtp.
// Anyone who knows a tester's email can open that account; that's accepted
// for the beta.

export const dynamic = 'force-dynamic'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export async function POST(request: Request) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY

  if (!supabaseUrl || !serviceRoleKey) {
    return NextResponse.json(
      { error: "Sign-in isn't set up on this server yet. Please try again later." },
      { status: 503 }
    )
  }

  let email = ''
  try {
    const body = await request.json()
    email = String(body?.email ?? '').trim().toLowerCase()
  } catch {
    // fall through to the validation below
  }

  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    return NextResponse.json({ error: 'Please enter a valid email address.' }, { status: 400 })
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  // New emails get an account, already confirmed. Existing emails keep their
  // account (same user id, same data); "already exists" is expected for them.
  const { error: createError } = await admin.auth.admin.createUser({
    email,
    email_confirm: true,
  })
  if (createError && createError.code !== 'email_exists' && createError.status !== 422) {
    console.error('email-signin createUser failed:', createError.message)
    return NextResponse.json({ error: "Couldn't sign you in. Please try again." }, { status: 500 })
  }

  // generateLink never sends an email; it only returns the token.
  const { data, error: linkError } = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email,
  })
  const tokenHash = data?.properties?.hashed_token
  if (linkError || !tokenHash) {
    console.error('email-signin generateLink failed:', linkError?.message)
    return NextResponse.json({ error: "Couldn't sign you in. Please try again." }, { status: 500 })
  }

  return NextResponse.json({ token_hash: tokenHash })
}
