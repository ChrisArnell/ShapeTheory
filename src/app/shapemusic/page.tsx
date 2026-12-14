'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import Link from 'next/link'
import { motion } from 'framer-motion'
import { supabase } from '@/lib/supabase'
import {
  saveUserShape,
  loadUserShape,
  getWeightedPredictions,
  getUserHistoryForChat,
  saveUserProfile,
  savePrediction,
  recordOutcome,
  outcomeFromActual,
  summarizeOutcomes,
  HIT_RATE_HALF_LIFE,
  deletePrediction,
  getPendingPredictions,
  getCompletedPredictions,
  getComponentCalibration,
  getSystemCalibration,
  type SystemCalibrationRow,
  type ComponentCalibration,
  getOrCreateAppUser,
  getAppUserId,
  createAssessment,
  updateAssessment,
  type AssessmentTurn,
  AppType
} from '@/lib/db'
import ShapeRadar from '@/components/ShapeRadar'
import ActivePredictions from '@/components/ActivePredictions'
import TasteBudsTable from '@/components/TasteBudsTable'

const APP_TYPE: AppType = 'music'

// Chat session persistence
const CHAT_STORAGE_KEY = 'shapemusic_chat_session'
const SESSION_TIMEOUT_MS = 60 * 60 * 1000 // 1 hour

interface ChatSession {
  messages: { role: string; content: string }[]
  lastActivity: number
  userId: string
}

interface LocalPrediction {
  id: string
  title: string
  artist?: string
  content_type: string
  hit_probability: number
  ai_probability?: number
  user_initiated?: boolean
  reasoning?: string
  calc?: Record<string, any>
  exploration?: boolean
  status: 'suggested' | 'locked' | 'completed'
  predicted_at?: string
  dbId?: string
  external_id?: string
  external_source?: string
  year?: number
}

interface CompletedPrediction {
  id: string
  title: string
  content_type: string
  hit_probability: number
  outcome: 'hit' | 'miss' | 'fence'
  completed_at: string
}

// Helper functions for chat session persistence
function saveChatSession(messages: { role: string; content: string }[], userId: string) {
  if (typeof window === 'undefined') return
  const session: ChatSession = {
    messages,
    lastActivity: Date.now(),
    userId
  }
  localStorage.setItem(CHAT_STORAGE_KEY, JSON.stringify(session))
}

function loadChatSession(userId: string): { role: string; content: string }[] | null {
  if (typeof window === 'undefined') return null
  try {
    const stored = localStorage.getItem(CHAT_STORAGE_KEY)
    if (!stored) return null

    const session: ChatSession = JSON.parse(stored)

    if (session.userId !== userId) {
      localStorage.removeItem(CHAT_STORAGE_KEY)
      return null
    }

    if (Date.now() - session.lastActivity > SESSION_TIMEOUT_MS) {
      localStorage.removeItem(CHAT_STORAGE_KEY)
      return null
    }

    return session.messages
  } catch {
    localStorage.removeItem(CHAT_STORAGE_KEY)
    return null
  }
}

function clearChatSession() {
  if (typeof window === 'undefined') return
  localStorage.removeItem(CHAT_STORAGE_KEY)
}

// The song whose rating conversation is being captured right now. After a
// rating, the next few chat turns are saved word for word to that song's
// assessment record until the talk moves on.
const ASSESSMENT_STORAGE_KEY = 'shapemusic_open_assessment'
const ASSESSMENT_TIMEOUT_MS = 30 * 60 * 1000 // stop capturing after 30 quiet minutes
const ASSESSMENT_MAX_USER_TURNS = 4

// The outcome message the app sends Abre after a rating. It stays in the chat
// history so Abre's follow-up has context, but isn't shown in the chat.
const OUTCOME_MESSAGE_PREFIX = '[PREDICTION OUTCOME:'

interface OpenAssessment {
  id: string
  userId: string
  title: string
  outcome: 'hit' | 'miss' | 'fence'
  predicted: number
  note: string
  conversation: AssessmentTurn[]
  userTurns: number
  lastActivity: number
}

function loadOpenAssessment(userId: string): OpenAssessment | null {
  if (typeof window === 'undefined') return null
  try {
    const stored = localStorage.getItem(ASSESSMENT_STORAGE_KEY)
    if (!stored) return null
    const a: OpenAssessment = JSON.parse(stored)
    if (a.userId !== userId || Date.now() - a.lastActivity > ASSESSMENT_TIMEOUT_MS) {
      localStorage.removeItem(ASSESSMENT_STORAGE_KEY)
      return null
    }
    return a
  } catch {
    localStorage.removeItem(ASSESSMENT_STORAGE_KEY)
    return null
  }
}

function storeOpenAssessment(a: OpenAssessment | null) {
  if (typeof window === 'undefined') return
  if (a) localStorage.setItem(ASSESSMENT_STORAGE_KEY, JSON.stringify(a))
  else localStorage.removeItem(ASSESSMENT_STORAGE_KEY)
}

// Ask Claude for the summary layer and save it. Returns whether the
// conversation has moved off the song.
async function summarizeAssessment(a: OpenAssessment): Promise<boolean> {
  try {
    const res = await fetch('/api/shapemusic/assessment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: a.title,
        outcome: a.outcome,
        predicted: a.predicted,
        note: a.note,
        conversation: a.conversation,
      }),
    })
    if (!res.ok) return false
    const data = await res.json()
    if (typeof data.summary === 'string') {
      await updateAssessment(a.id, {
        summary: data.summary,
        summary_version: data.version,
        summary_model: data.model,
      })
    }
    return data.moved_on === true
  } catch (err) {
    console.warn('Assessment summary failed:', err)
    return false
  }
}

// Beta sign-in: email only, no password, no email sent.
// The server route finds or creates the account and returns a one-time token,
// which we trade for a normal Supabase session.
function MusicAuth({ onAuth }: { onAuth: () => void }) {
  const [email, setEmail] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setError('')

    try {
      const res = await fetch('/api/auth/email-signin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || !body.token_hash) {
        throw new Error(body.error || "Couldn't sign you in. Please try again.")
      }

      const { error } = await supabase.auth.verifyOtp({
        token_hash: body.token_hash,
        type: 'magiclink',
      })
      if (error) throw error
      onAuth()
    } catch (err: any) {
      setError(err.message)
    }

    setLoading(false)
  }

  return (
    <div className="max-w-sm mx-auto">
      <h2 className="text-xl font-semibold mb-4">Sign In to Shape Music</h2>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="block text-sm font-medium mb-1">Email</label>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full p-2 border rounded bg-white dark:bg-gray-900 dark:border-gray-700"
            autoComplete="email"
            required
          />
        </div>

        {error && (
          <p className="text-red-500 text-sm">{error}</p>
        )}

        <button
          type="submit"
          disabled={loading}
          className="w-full px-4 py-2 bg-purple-600 text-white rounded hover:bg-purple-700 disabled:opacity-50"
        >
          {loading ? 'Signing in...' : 'Continue'}
        </button>
      </form>

      <p className="mt-4 text-sm text-center text-gray-600 dark:text-gray-400">
        No password needed. New here? Your email starts a new account.
      </p>
    </div>
  )
}

export default function ShapeMusicHome() {
  const [authUser, setAuthUser] = useState<any>(null)
  const [appUserId, setAppUserId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [favorites, setFavorites] = useState('')
  const [shape, setShape] = useState<any>(null)
  const [shapeLoading, setShapeLoading] = useState(false)
  // Track if we've completed the initial shape check for this user
  // This prevents showing new user screen before we've checked the database
  const [shapeChecked, setShapeChecked] = useState(false)
  const [chatLoading, setChatLoading] = useState(false)
  // After a few seconds of waiting, swap "Thinking..." for a hint that Abre is
  // probably looking up a song (web search replies take ~15-20s)
  const [chatSlow, setChatSlow] = useState(false)
  const [chatMessages, setChatMessages] = useState<{role: string, content: string}[]>([])
  const [input, setInput] = useState('')
  const [shapeUpdated, setShapeUpdated] = useState(false)
  const [activePredictions, setActivePredictions] = useState<LocalPrediction[]>([])
  const [completedPredictions, setCompletedPredictions] = useState<CompletedPrediction[]>([])
  const [componentCalibration, setComponentCalibration] = useState<ComponentCalibration[] | null>(null)
  const [systemCalibration, setSystemCalibration] = useState<SystemCalibrationRow[] | null>(null)
  const [historyExpanded, setHistoryExpanded] = useState(false)
  const [showAppInfo, setShowAppInfo] = useState(false)
  const [showAbreInfo, setShowAbreInfo] = useState(false)
  const [showWaysToUse, setShowWaysToUse] = useState(false)
  const [showTastebuds, setShowTastebuds] = useState(false)
  const [showTasteBuds, setShowTasteBuds] = useState(false)
  const [readInfoButtons, setReadInfoButtons] = useState<Set<string>>(new Set())
  const [chatSessionRestored, setChatSessionRestored] = useState(false)
  const [setupError, setSetupError] = useState<string | null>(null)

  // Shape animation state
  const [shapeAnimating, setShapeAnimating] = useState(false)
  const [animationPhase, setAnimationPhase] = useState<'idle' | 'rising' | 'morphing' | 'holding' | 'falling'>('idle')
  const [changedDimensions, setChangedDimensions] = useState<string[]>([])
  const [displayDimensions, setDisplayDimensions] = useState<Record<string, number> | null>(null)
  const [glowIntensity, setGlowIntensity] = useState(0)

  // Track the user ID we've loaded shape for to prevent duplicate loads
  const loadedUserIdRef = useRef<string | null>(null)

  // Ref for auto-scrolling chat to bottom (scroll container, not page)
  const chatContainerRef = useRef<HTMLDivElement>(null)

  // Auto-scroll chat to bottom when new messages arrive
  useEffect(() => {
    if (chatContainerRef.current) {
      chatContainerRef.current.scrollTop = chatContainerRef.current.scrollHeight
    }
  }, [chatMessages, chatLoading, chatSlow])

  // Start a 5-second timer each time Abre starts replying; reset when she finishes
  useEffect(() => {
    if (!chatLoading) {
      setChatSlow(false)
      return
    }
    const timer = setTimeout(() => setChatSlow(true), 5000)
    return () => clearTimeout(timer)
  }, [chatLoading])

  // Check auth state and get/create music user
  useEffect(() => {
    let subscription: { unsubscribe: () => void } | null = null
    let loadingResolved = false

    // Safety timeout: ensure loading state resolves even if something unexpected happens
    const safetyTimeout = setTimeout(() => {
      if (!loadingResolved) {
        console.warn('Auth check timed out, proceeding in logged-out state')
        setLoading(false)
      }
    }, 3000)

    try {
      supabase.auth.getSession()
        .then(async ({ data: { session } }) => {
          loadingResolved = true
          clearTimeout(safetyTimeout)
          if (session?.user) {
            setAuthUser(session.user)
            // Get or create music-specific user
            console.log('Auth session found, getting app user for:', session.user.id)
            try {
              // Add timeout to prevent hanging
              const musicUserIdPromise = getOrCreateAppUser(session.user.id, APP_TYPE)
              const timeoutPromise = new Promise<null>((_, reject) =>
                setTimeout(() => reject(new Error('Setup timed out')), 10000)
              )
              const musicUserId = await Promise.race([musicUserIdPromise, timeoutPromise])
              console.log('Got musicUserId:', musicUserId)
              if (musicUserId) {
                // Set shapeLoading BEFORE setAppUserId to prevent flash of new user screen
                setShapeLoading(true)
                setAppUserId(musicUserId)
                setSetupError(null)
              } else {
                console.error('getOrCreateAppUser returned null')
                setSetupError('Failed to connect to database. Please try again.')
              }
            } catch (err) {
              console.error('Failed to get/create app user:', err)
              setSetupError('Failed to connect to database. Please try again.')
            }
          }
          setLoading(false)
        })
        .catch((error) => {
          loadingResolved = true
          clearTimeout(safetyTimeout)
          console.error('Failed to get auth session:', error)
          setLoading(false) // Allow app to render in logged-out state
        })

      const { data } = supabase.auth.onAuthStateChange(async (_event, session) => {
        if (session?.user) {
          setAuthUser(session.user)
          try {
            const musicUserIdPromise = getOrCreateAppUser(session.user.id, APP_TYPE)
            const timeoutPromise = new Promise<null>((_, reject) =>
              setTimeout(() => reject(new Error('Setup timed out')), 10000)
            )
            const musicUserId = await Promise.race([musicUserIdPromise, timeoutPromise])
            if (musicUserId) {
              // Set shapeLoading BEFORE setAppUserId to prevent flash of new user screen
              setShapeLoading(true)
              setAppUserId(musicUserId)
              setSetupError(null)
            } else {
              setSetupError('Failed to connect to database. Please try again.')
            }
          } catch (err) {
            console.error('Failed to get/create app user on auth change:', err)
            setSetupError('Failed to connect to database. Please try again.')
          }
        } else {
          setAuthUser(null)
          setAppUserId(null)
          setSetupError(null)
        }
      })
      subscription = data.subscription
    } catch (error) {
      loadingResolved = true
      clearTimeout(safetyTimeout)
      console.error('Supabase client initialization failed:', error)
      setLoading(false) // Allow app to render in logged-out state
    }

    return () => {
      clearTimeout(safetyTimeout)
      subscription?.unsubscribe()
    }
  }, [])

  // Load read info buttons from localStorage
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem('shapemusic_read_info')
      if (stored) {
        setReadInfoButtons(new Set(JSON.parse(stored)))
      }
    }
  }, [])

  const markInfoRead = (key: string) => {
    setReadInfoButtons(prev => {
      const newSet = new Set(prev)
      newSet.add(key)
      localStorage.setItem('shapemusic_read_info', JSON.stringify(Array.from(newSet)))
      return newSet
    })
  }

  // Load existing shape when app user is ready
  useEffect(() => {
    if (appUserId) {
      // Only load if user ID changed - prevents duplicate loads
      if (loadedUserIdRef.current === appUserId) {
        return
      }
      // Clear previous user's data before loading new user's data
      // This prevents data leakage when switching accounts
      setShape(null)
      setActivePredictions([])
      setCompletedPredictions([])
      setChatMessages([])
      setChatSessionRestored(false)

      loadedUserIdRef.current = appUserId
      setShapeLoading(true)
      setShapeChecked(false)
      loadExistingShape()
    } else {
      // User logged out - reset ALL user-specific state
      loadedUserIdRef.current = null
      setShapeChecked(false)
      setShape(null)
      setActivePredictions([])
      setCompletedPredictions([])
      setChatMessages([])
      setChatSessionRestored(false)
    }
  }, [appUserId])

  // Persist chat messages to localStorage
  useEffect(() => {
    if (appUserId && chatMessages.length > 0 && chatSessionRestored) {
      saveChatSession(chatMessages, appUserId)
    }
  }, [chatMessages, appUserId, chatSessionRestored])

  // Shape animation
  const animateShapeUpdate = useCallback(async (
    oldDimensions: Record<string, number>,
    newDimensions: Record<string, number>,
    changed: string[]
  ) => {
    setShapeAnimating(true)
    setChangedDimensions(changed)
    setDisplayDimensions(oldDimensions)

    setAnimationPhase('rising')
    const glowSteps = 20
    for (let i = 0; i <= glowSteps; i++) {
      await new Promise(r => setTimeout(r, 40))
      setGlowIntensity(i / glowSteps)
    }

    setAnimationPhase('morphing')
    const morphSteps = 30
    for (let i = 0; i <= morphSteps; i++) {
      const t = i / morphSteps
      const interpolated: Record<string, number> = {}
      for (const key of Object.keys(newDimensions)) {
        const oldVal = oldDimensions[key] || 5
        const newVal = newDimensions[key]
        interpolated[key] = oldVal + (newVal - oldVal) * t
      }
      setDisplayDimensions(interpolated)
      await new Promise(r => setTimeout(r, 20))
    }

    setAnimationPhase('holding')
    await new Promise(r => setTimeout(r, 800))

    setAnimationPhase('falling')
    for (let i = glowSteps; i >= 0; i--) {
      await new Promise(r => setTimeout(r, 40))
      setGlowIntensity(i / glowSteps)
    }
    await new Promise(r => setTimeout(r, 800))

    setAnimationPhase('idle')
    setShapeAnimating(false)
    setChangedDimensions([])
    setDisplayDimensions(null)
  }, [])

  const loadExistingShape = async () => {
    if (!appUserId) {
      setShapeLoading(false)
      return
    }

    try {
      const existingShape = await loadUserShape(appUserId, APP_TYPE)
      if (existingShape && Object.keys(existingShape).length > 0) {
        setShape({ dimensions: existingShape, summary: 'Welcome back!' })

        const storedMessages = loadChatSession(appUserId)
        if (storedMessages && storedMessages.length > 0) {
          setChatMessages(storedMessages)
        } else {
          setChatMessages([{
            role: 'assistant',
            content: "Hey! Abre here. Good to see you again. Looking for something to listen to? Or want to refine your music shape? Tell me what you've been into lately, or ask for recommendations."
          }])
        }
        setChatSessionRestored(true)

        // Load existing pending predictions
        const pending = await getPendingPredictions(appUserId, APP_TYPE)
        if (pending && pending.length > 0) {
          setActivePredictions(pending.map((p: any) => ({
            id: p.id,
            dbId: p.id,
            title: p.content?.title || 'Unknown',
            content_type: p.content?.content_type || 'album',
            hit_probability: p.predicted_enjoyment,
            status: 'locked' as const,
            predicted_at: p.predicted_at
          })))
        }

        // Per-part calibration of calculated hit chances (none until outcomes come in)
        getComponentCalibration(appUserId, APP_TYPE).then(setComponentCalibration)
        getSystemCalibration(APP_TYPE).then(setSystemCalibration)

        // Load completed predictions
        const completed = await getCompletedPredictions(appUserId, APP_TYPE, null)
        if (completed && completed.length > 0) {
          setCompletedPredictions(completed.map((p: any) => {
            const outcome = outcomeFromActual(p.actual_enjoyment)
            return {
              id: p.id,
              title: p.content?.title || 'Unknown',
              content_type: p.content?.content_type || 'album',
              hit_probability: p.predicted_enjoyment,
              outcome,
              completed_at: p.completed_at
            }
          }))
        }
      }
    } finally {
      setShapeLoading(false)
      setShapeChecked(true) // Mark that we've completed checking for existing shape
    }
  }

  const retrySetup = async () => {
    if (!authUser) {
      console.error('Cannot retry setup: no auth user')
      return
    }
    setSetupError(null)
    try {
      const musicUserIdPromise = getOrCreateAppUser(authUser.id, APP_TYPE)
      const timeoutPromise = new Promise<null>((_, reject) =>
        setTimeout(() => reject(new Error('Setup timed out')), 10000)
      )
      const musicUserId = await Promise.race([musicUserIdPromise, timeoutPromise])
      if (musicUserId) {
        setAppUserId(musicUserId)
      } else {
        setSetupError('Failed to connect to database. Please try again.')
      }
    } catch (err) {
      console.error('Retry setup failed:', err)
      setSetupError('Failed to connect to database. Please try again.')
    }
  }

  const captureShape = async () => {
    if (!favorites.trim()) {
      console.error('Cannot capture shape: no favorites entered')
      return
    }
    if (!appUserId) {
      console.error('Cannot capture shape: appUserId is null - user may not be fully authenticated')
      return
    }
    setShapeLoading(true)

    try {
      const res = await fetch('/api/shapemusic/shape', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ favorites })
      })
      const data = await res.json()

      const saved = await saveUserShape(appUserId, data.dimensions, APP_TYPE)
      if (saved) {
        console.log('Music shape saved to database')
      }

      setShape(data)
      setShapeChecked(true) // User now has a shape
      setChatMessages([{ role: 'assistant', content: data.summary }])
      setChatSessionRestored(true)
    } catch (err) {
      console.error('Error capturing shape:', err)
    }

    setShapeLoading(false)
  }

  const sendMessage = async () => {
    if (!input.trim() || !shape || !appUserId) return

    const userText = input
    const newMessages = [...chatMessages, { role: 'user', content: userText }]
    setChatMessages(newMessages)
    setInput('')
    setChatLoading(true)

    try {
      const [shapebaseData, userHistory] = await Promise.all([
        getWeightedPredictions(shape.dimensions, 8.0, 15, APP_TYPE),
        getUserHistoryForChat(appUserId, APP_TYPE)
      ])

      const res = await fetch('/api/shapemusic/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: newMessages,
          shape: shape.dimensions,
          shapebaseData,
          userHistory,
          appUserId
        })
      })
      const data = await res.json()

      if (data.shapeUpdates && data.shapeUpdates.updates) {
        const oldDimensions = { ...shape.dimensions }
        const newDimensions = { ...shape.dimensions, ...data.shapeUpdates.updates }
        const changedKeys = Object.keys(data.shapeUpdates.updates)

        const saved = await saveUserShape(appUserId, newDimensions, APP_TYPE)
        if (saved) {
          setShape({ ...shape, dimensions: newDimensions })
          setShapeUpdated(true)
          setTimeout(() => setShapeUpdated(false), 3000)
          animateShapeUpdate(oldDimensions, newDimensions, changedKeys)
        }
      }

      if (data.nameUpdate || data.moodUpdate) {
        await saveUserProfile(appUserId, {
          ...(data.nameUpdate && { display_name: data.nameUpdate }),
          ...(data.moodUpdate && { current_mood: data.moodUpdate })
        }, APP_TYPE)
      }

      if (data.newPredictions && data.newPredictions.length > 0) {
        const newPreds: LocalPrediction[] = data.newPredictions.map((pred: any, idx: number) => ({
          id: `suggested-${Date.now()}-${idx}`,
          title: pred.title,
          artist: pred.artist,
          content_type: pred.content_type,
          hit_probability: pred.hit_probability,
          ai_probability: pred.ai_probability,
          user_initiated: pred.user_initiated,
          reasoning: pred.reasoning,
          calc: pred.calc,
          exploration: pred.exploration,
          status: 'suggested' as const
        }))
        setActivePredictions(prev => [...prev, ...newPreds])
      }

      setChatMessages([...newMessages, { role: 'assistant', content: data.response }])

      captureAssessmentTurn(userText, data.response ?? '', !!(data.newPredictions && data.newPredictions.length > 0))
    } catch (err) {
      console.error('Error sending message:', err)
    }

    setChatLoading(false)
  }

  // After a rating, add the next chat exchange to that song's assessment
  // record, refresh its summary, and stop once the talk moves on.
  const captureAssessmentTurn = (userText: string, reply: string, madeNewPredictions: boolean) => {
    if (!appUserId) return
    const open = loadOpenAssessment(appUserId)
    if (!open) return
    const now = new Date().toISOString()
    const a: OpenAssessment = {
      ...open,
      conversation: [
        ...open.conversation,
        { role: 'user', content: userText, at: now },
        ...(reply ? [{ role: 'assistant' as const, content: reply, at: now }] : []),
      ],
      userTurns: open.userTurns + 1,
      lastActivity: Date.now(),
    }
    const reachedLimit = madeNewPredictions || a.userTurns >= ASSESSMENT_MAX_USER_TURNS
    storeOpenAssessment(reachedLimit ? null : a)
    ;(async () => {
      await updateAssessment(a.id, { conversation: a.conversation })
      const movedOn = await summarizeAssessment(a)
      if (movedOn || reachedLimit) {
        if (movedOn && loadOpenAssessment(appUserId)?.id === a.id) storeOpenAssessment(null)
        await updateAssessment(a.id, { capture_closed: true })
      }
    })()
  }

  // Stop capturing for the current song (new rating, new conversation, sign-out).
  const closeOpenAssessment = () => {
    if (!appUserId) return
    const open = loadOpenAssessment(appUserId)
    storeOpenAssessment(null)
    if (open) updateAssessment(open.id, { capture_closed: true })
  }

  const handleSignOut = async () => {
    closeOpenAssessment()
    clearChatSession()
    await supabase.auth.signOut()
    setShape(null)
    setChatMessages([])
    setFavorites('')
    setActivePredictions([])
    setAppUserId(null)
  }

  const startNewConversation = () => {
    closeOpenAssessment()
    clearChatSession()
    setChatMessages([{
      role: 'assistant',
      content: "Fresh start! What can I help you with? Looking for music recommendations, want to refine your shape, or just want to chat about what you've been listening to?"
    }])
  }

  const handleLockIn = async (prediction: LocalPrediction) => {
    if (!appUserId || !shape) return

    // Look up canonical content info from MusicBrainz
    let externalId: string | undefined
    let externalSource: string | undefined
    let year: number | undefined
    // Format title with artist for display (e.g., "Stranger in the Alps - Phoebe Bridgers")
    let canonicalTitle = prediction.artist
      ? `${prediction.title} - ${prediction.artist}`
      : prediction.title

    try {
      // Build search query including artist for more accurate matching
      const searchQuery = prediction.artist
        ? `${prediction.title} ${prediction.artist}`
        : prediction.title

      const lookupRes = await fetch('/api/lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: searchQuery,
          content_type: prediction.content_type,
          artist: prediction.artist // Pass artist for validation
        })
      })
      const lookupData = await lookupRes.json()

      if (lookupData.results && lookupData.results.length > 0) {
        // If artist was specified, try to find a result that matches the artist
        let match = lookupData.results[0]
        if (prediction.artist) {
          const artistLower = prediction.artist.toLowerCase()
          const artistMatch = lookupData.results.find((r: any) =>
            r.metadata?.artist?.toLowerCase().includes(artistLower) ||
            r.title?.toLowerCase().includes(artistLower)
          )
          if (artistMatch) {
            match = artistMatch
          }
        }
        externalId = match.external_id
        externalSource = match.external_source
        year = match.year
        canonicalTitle = match.title
      }
    } catch (err) {
      console.error('Content lookup failed, saving with title only:', err)
    }

    const dbId = await savePrediction(
      appUserId,
      canonicalTitle,
      prediction.content_type,
      prediction.hit_probability,
      shape.dimensions,
      undefined,
      externalId,
      externalSource,
      year,
      prediction.ai_probability,
      APP_TYPE,
      prediction.calc ? { ...prediction.calc, reasoning: prediction.reasoning ?? null } : null,
      {
        predictorVersion: prediction.calc?.version,
        exploration: prediction.user_initiated ? false : prediction.exploration,
      }
    )

    if (dbId) {
      setActivePredictions(prev =>
        prev.map(p =>
          p.id === prediction.id
            ? { ...p, title: canonicalTitle, artist: prediction.artist, status: 'locked' as const, dbId, external_id: externalId, external_source: externalSource, year }
            : p
        )
      )
    }
  }

  const handleDismiss = (predictionId: string) => {
    setActivePredictions(prev => prev.filter(p => p.id !== predictionId))
  }

  const handleRecordOutcome = async (predictionId: string, outcome: 'hit' | 'miss' | 'fence', notes?: string) => {
    const prediction = activePredictions.find(p => p.id === predictionId)
    if (!prediction?.dbId) return

    const outcomeValue = outcome === 'hit' ? 10 : outcome === 'fence' ? 5 : 0
    const success = await recordOutcome(prediction.dbId, outcomeValue, undefined, notes)

    if (success) {
      setCompletedPredictions(prev => [{
        id: prediction.dbId!,
        title: prediction.title,
        content_type: prediction.content_type,
        hit_probability: prediction.hit_probability,
        outcome,
        completed_at: new Date().toISOString()
      }, ...prev])

      setActivePredictions(prev => prev.filter(p => p.id !== predictionId))
      getComponentCalibration(appUserId!, APP_TYPE).then(setComponentCalibration)
      getSystemCalibration(APP_TYPE).then(setSystemCalibration)

      // Send outcome to Abre (including fence now)
      if (shape && appUserId) {
        const outcomeLabel = outcome === 'hit' ? 'HIT' : outcome === 'fence' ? 'FENCE' : 'MISS'
        const notesSection = notes ? ` User comment: "${notes}"` : ''

        let instruction = ''
        if (outcome === 'hit') {
          instruction = 'Quick acknowledgment, maybe mention ONE dimension that fits.'
        } else if (outcome === 'miss') {
          instruction = "Brief, warm response. Ask what didn't land."
        } else {
          instruction = 'Acknowledge the mixed feelings. The comment explains what worked or didn\'t.'
        }

        const outcomeMessage = `${OUTCOME_MESSAGE_PREFIX} "${prediction.title}" - predicted ${prediction.hit_probability}%, result: ${outcomeLabel}.${notesSection} Keep it brief (1-2 sentences). ${instruction} Don't be over the top.]`

        const newMessages = [...chatMessages, { role: 'user', content: outcomeMessage }]
        let abreReply = ''

        try {
          const [shapebaseData, userHistory] = await Promise.all([
            getWeightedPredictions(shape.dimensions, 8.0, 15, APP_TYPE),
            getUserHistoryForChat(appUserId, APP_TYPE)
          ])

          const res = await fetch('/api/shapemusic/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              messages: newMessages,
              shape: shape.dimensions,
              shapebaseData,
              userHistory,
              appUserId
            })
          })
          const data = await res.json()

          if (data.response) {
            // Keep the outcome message in the history (hidden in the chat) so
            // Abre knows which song the follow-up is about.
            setChatMessages(prev => [
              ...prev,
              { role: 'user', content: outcomeMessage },
              { role: 'assistant', content: data.response },
            ])
          }
          abreReply = data.response ?? ''
        } catch (err) {
          console.error('Error getting Abre comment:', err)
        }

        // Start this song's assessment record: the outcome message and Abre's
        // reply, word for word. Later chat turns about the song are added to it.
        closeOpenAssessment()
        const now = new Date().toISOString()
        const conversation: AssessmentTurn[] = [
          { role: 'app', content: outcomeMessage, at: now },
          ...(abreReply ? [{ role: 'assistant' as const, content: abreReply, at: now }] : []),
        ]
        const assessmentId = await createAssessment(prediction.dbId, outcome, conversation)
        if (assessmentId) {
          const a: OpenAssessment = {
            id: assessmentId,
            userId: appUserId,
            title: prediction.title,
            outcome,
            predicted: prediction.hit_probability,
            note: notes ?? '',
            conversation,
            userTurns: 0,
            lastActivity: Date.now(),
          }
          storeOpenAssessment(a)
          // Nothing to summarize until the listener has said something.
          if (notes) summarizeAssessment(a)
        }
      }
    }
  }

  const handleDeletePrediction = async (predictionId: string) => {
    const prediction = activePredictions.find(p => p.id === predictionId)

    // If it's locked in the database, delete it there first
    if (prediction?.dbId) {
      const deleted = await deletePrediction(prediction.dbId)
      if (!deleted) {
        // Database deletion failed - don't remove from local state
        // This prevents the prediction from "popping back" on refresh
        console.error('Failed to delete prediction from database')
        return
      }
    }

    // Only remove from local state after successful database deletion
    setActivePredictions(prev => prev.filter(p => p.id !== predictionId))
  }

  if (loading) {
    return (
      <main className="min-h-screen p-8 max-w-2xl mx-auto">
        <p>Loading...</p>
      </main>
    )
  }

  return (
    <main className="min-h-screen p-8 max-w-2xl mx-auto relative">
      {/* Giant faint shape in background */}
      {shape && shape.dimensions && (
        <motion.div
          className={`fixed inset-0 flex items-center justify-center pointer-events-none ${
            animationPhase === 'idle' ? 'z-0' : 'z-50'
          }`}
          initial={{ opacity: 0.12, scale: 1 }}
          animate={{
            opacity: animationPhase === 'idle' || animationPhase === 'falling' ? 0.12 : 0.7,
            scale: animationPhase === 'idle' || animationPhase === 'falling' ? 1 : 1.15,
          }}
          transition={{
            duration: animationPhase === 'rising' ? 0.8 : animationPhase === 'falling' ? 0.8 : 0.3,
            ease: animationPhase === 'rising' ? 'easeOut' : 'easeInOut'
          }}
        >
          <ShapeRadar
            dimensions={displayDimensions || shape.dimensions}
            size={800}
            highlightedDimensions={changedDimensions}
            glowIntensity={glowIntensity}
          />
        </motion.div>
      )}

      <motion.div
        className="relative z-10"
        animate={{
          opacity: animationPhase === 'idle' ? 1 : 0.15,
        }}
        transition={{ duration: 0.5 }}
      >
        <div className="flex justify-between items-start mb-2">
          <div className="flex items-center gap-4">
            {shape && shape.dimensions && (
              <div className={`transition-all duration-500 ${shapeUpdated ? 'scale-110' : ''}`}>
                <ShapeRadar dimensions={shape.dimensions} size={150} />
              </div>
            )}
            <div>
              <h1 className="text-3xl font-bold">Shape Music</h1>
              <p className="text-gray-600 dark:text-gray-400">
                A Shape Theory App
              </p>
              <p className="text-sm text-gray-500 dark:text-gray-500 italic">
                Accounting, for Taste
              </p>
            </div>
          </div>
          {authUser && (
            <button
              onClick={handleSignOut}
              className="text-sm text-gray-500 hover:text-gray-700 dark:hover:text-gray-300"
            >
              Sign out
            </button>
          )}
        </div>

        {authUser && (
          <div className="flex items-center gap-4 mb-8">
            <p className="text-sm text-gray-500">{authUser.email}</p>
            <button
              onClick={() => { setShowAppInfo(true); markInfoRead('appInfo') }}
              className={`text-xs px-2 py-1 border rounded min-w-[90px] text-center ${
                readInfoButtons.has('appInfo')
                  ? 'border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-800'
                  : 'border-purple-400 dark:border-purple-500 text-purple-600 dark:text-purple-400 hover:bg-purple-50 dark:hover:bg-purple-900/30'
              }`}
            >
              What is this?
            </button>
            <button
              onClick={() => { setShowAbreInfo(true); markInfoRead('abreInfo') }}
              className={`text-xs px-2 py-1 border rounded min-w-[90px] text-center ${
                readInfoButtons.has('abreInfo')
                  ? 'border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-800'
                  : 'border-purple-400 dark:border-purple-500 text-purple-600 dark:text-purple-400 hover:bg-purple-50 dark:hover:bg-purple-900/30'
              }`}
            >
              Who is Abre?
            </button>
            <button
              onClick={() => { setShowTastebuds(true); markInfoRead('tastebuds') }}
              className={`text-xs px-2 py-1 border rounded min-w-[90px] text-center ${
                readInfoButtons.has('tastebuds')
                  ? 'border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-800'
                  : 'border-purple-400 dark:border-purple-500 text-purple-600 dark:text-purple-400 hover:bg-purple-50 dark:hover:bg-purple-900/30'
              }`}
            >
              Tastebuds
            </button>
            <button
              onClick={() => { setShowTasteBuds(true); markInfoRead('tasteBuds') }}
              className={`text-xs px-2 py-1 border rounded min-w-[90px] text-center ${
                readInfoButtons.has('tasteBuds')
                  ? 'border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-800'
                  : 'border-purple-400 dark:border-purple-500 text-purple-600 dark:text-purple-400 hover:bg-purple-50 dark:hover:bg-purple-900/30'
              }`}
            >
              Taste Buds
            </button>
            {shape && (
              <button
                onClick={() => { setShowWaysToUse(true); markInfoRead('waysToUse') }}
                className={`text-xs px-2 py-1 border rounded min-w-[90px] text-center ${
                  readInfoButtons.has('waysToUse')
                    ? 'border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-800'
                    : 'border-purple-400 dark:border-purple-500 text-purple-600 dark:text-purple-400 hover:bg-purple-50 dark:hover:bg-purple-900/30'
                }`}
              >
                Ways to use
              </button>
            )}
            <Link
              href="/essays"
              className="text-xs px-2 py-1 border rounded min-w-[90px] text-center border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-800"
            >
              Essays
            </Link>
          </div>
        )}

        {/* App Info Popup */}
        {showAppInfo && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setShowAppInfo(false)}>
            <div className="bg-white dark:bg-gray-800 rounded-lg p-6 max-w-md mx-4 shadow-xl" onClick={e => e.stopPropagation()}>
              <h2 className="text-xl font-bold mb-4">What is Shape Music?</h2>
              <div className="space-y-3 text-sm text-gray-600 dark:text-gray-300">
                <p>
                  We're attempting to discover things that don't seem to be discovered yet — how to "shape up" a human listener, and how to "shape up" a song.
                </p>
                <p>
                  Together, we're going to dismiss the notion that there is no accounting for taste. This <em>is</em> accounting, for taste.
                </p>
                <p>
                  Shape Music maps your music preferences across multiple dimensions — not genres, but <em>how</em> you experience music. Things like your need for energy, appreciation for complexity, preference for lyrical depth, and openness to experimentation.
                </p>
                <p>
                  Your "home base" on each dimension can change over time. What you can flex on changes too, with an energy cost. These are things we'll learn together.
                </p>
                <p>
                  As you rate music and refine your shape, we learn from listeners with similar shapes to make better predictions — closing the loop between recommendation and outcome.
                </p>
              </div>
              <button
                onClick={() => setShowAppInfo(false)}
                className="mt-4 w-full py-2 bg-purple-600 text-white rounded hover:bg-purple-700"
              >
                Got it
              </button>
            </div>
          </div>
        )}

        {/* Abre Info Popup */}
        {showAbreInfo && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setShowAbreInfo(false)}>
            <div className="bg-white dark:bg-gray-800 rounded-lg p-6 max-w-md mx-4 shadow-xl" onClick={e => e.stopPropagation()}>
              <h2 className="text-xl font-bold mb-4">Who is Abre?</h2>
              <div className="space-y-3 text-sm text-gray-600 dark:text-gray-300">
                <p>
                  <strong>Abre</strong> (AH-bray) is your guide through Shape Music. The name means "opens" in Spanish and Portuguese - and as an imperative, it's a gentle command: <em>open</em>.
                </p>
                <p>
                  That's what Abre is here to do: open you to music you didn't know you needed, open connections between you and listeners who share your taste, and open your understanding of why certain sounds just work for you.
                </p>
                <p>
                  Abre is warm but direct, curious about patterns, and genuinely invested in getting music recommendations right for you. She'll ask questions, propose shape adjustments, and always be honest when something's a tricky call.
                </p>
              </div>
              <button
                onClick={() => setShowAbreInfo(false)}
                className="mt-4 w-full py-2 bg-purple-600 text-white rounded hover:bg-purple-700"
              >
                Got it
              </button>
            </div>
          </div>
        )}

        {/* Ways to Use Popup */}
        {showWaysToUse && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setShowWaysToUse(false)}>
            <div className="bg-white dark:bg-gray-800 rounded-lg p-6 max-w-lg mx-4 shadow-xl max-h-[80vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
              <h2 className="text-xl font-bold mb-4">Ways to Use Shape Music</h2>
              <div className="space-y-4 text-sm text-gray-600 dark:text-gray-300">

                <div>
                  <h3 className="font-semibold text-gray-900 dark:text-white mb-1">Ask for recommendations</h3>
                  <p className="text-gray-500 dark:text-gray-400 italic mb-1">"What should I listen to?" or "I need something chill"</p>
                  <p>Abre will suggest music based on your shape and current mood. She'll give you a mix of high and low probability matches - the misses help define your edges.</p>
                </div>

                <div>
                  <h3 className="font-semibold text-gray-900 dark:text-white mb-1">Take a dimension quiz</h3>
                  <p className="text-gray-500 dark:text-gray-400 italic mb-1">"Quiz me on complexity" or "I want to explore my energy preference"</p>
                  <p>Abre will ask you targeted questions to refine specific dimensions of your music shape.</p>
                </div>

                <div>
                  <h3 className="font-semibold text-gray-900 dark:text-white mb-1">Lock in predictions</h3>
                  <p className="text-gray-500 dark:text-gray-400 italic mb-1">"Lock that in" or "Add it to my list"</p>
                  <p>When Abre recommends something you're going to listen to, lock it in. After you listen, report back - this closes the loop and helps us learn.</p>
                </div>

                <div>
                  <h3 className="font-semibold text-gray-900 dark:text-white mb-1">Make your own predictions</h3>
                  <p className="text-gray-500 dark:text-gray-400 italic mb-1">"I'm about to listen to Kid A and I think 80% it hits"</p>
                  <p>You can predict your own enjoyment before listening. Abre will also give her prediction - now you're both on record.</p>
                </div>

                <div>
                  <h3 className="font-semibold text-gray-900 dark:text-white mb-1">Share what you loved or hated</h3>
                  <p className="text-gray-500 dark:text-gray-400 italic mb-1">"I just finished listening to In Rainbows and it was incredible"</p>
                  <p>Strong reactions help refine your shape. Abre may propose adjustments based on patterns she notices.</p>
                </div>

              </div>
              <button
                onClick={() => setShowWaysToUse(false)}
                className="mt-4 w-full py-2 bg-purple-600 text-white rounded hover:bg-purple-700"
              >
                Got it
              </button>
            </div>
          </div>
        )}

        {/* Tastebuds Popup - The dimensions themselves */}
        {showTastebuds && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setShowTastebuds(false)}>
            <div className="bg-white dark:bg-gray-800 rounded-lg p-6 max-w-md mx-4 shadow-xl" onClick={e => e.stopPropagation()}>
              <h2 className="text-xl font-bold mb-4">Tastebuds</h2>
              <div className="space-y-3 text-sm text-gray-600 dark:text-gray-300">
                <p>
                  <strong>Tastebuds</strong> are the dimensions of your shape — the axes along which we measure how you experience music.
                </p>
                <p>
                  Just like your tongue has taste buds for sweet, salty, sour, bitter, and umami, your musical palate has "tastebuds" for things like energy, complexity, emotional rawness, and sonic experimentation.
                </p>
                <p>
                  Each tastebud has a "home base" — where you naturally sit on that dimension. But you can flex away from home base, with an energy cost. Some days you have more capacity to stretch than others.
                </p>
                <p>
                  Your tastebuds aren't fixed. They can shift over time as you grow, as life changes, as you're exposed to new sounds. We're learning together what causes these shifts and how to predict them.
                </p>
              </div>
              <button
                onClick={() => setShowTastebuds(false)}
                className="mt-4 w-full py-2 bg-purple-600 text-white rounded hover:bg-purple-700"
              >
                Got it
              </button>
            </div>
          </div>
        )}

        {/* Taste Buds Popup - Other listeners with similar shapes */}
        {showTasteBuds && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setShowTasteBuds(false)}>
            <div className="bg-white dark:bg-gray-800 rounded-lg p-6 max-w-md mx-4 shadow-xl" onClick={e => e.stopPropagation()}>
              <h2 className="text-xl font-bold mb-4">Taste Buds</h2>
              <div className="space-y-3 text-sm text-gray-600 dark:text-gray-300">
                <p>
                  <strong>Taste Buds</strong> are other listeners whose shapes resemble yours — people who experience music the way you do.
                </p>
                <p>
                  When we make predictions about what you'll enjoy, we look at what your Taste Buds loved and hated. Their hits and misses teach us about yours, and vice versa.
                </p>
                <p>
                  This is different from "people who liked this also liked that" — we're not matching on content, we're matching on the <em>shape</em> of how you listen. Your Taste Bud might have completely different favorite artists, but they process music the same way you do.
                </p>
                <p>
                  As more people use Shape Music, your network of Taste Buds grows, and our predictions get sharper. Every outcome you report helps everyone with a similar shape.
                </p>
              </div>
              <button
                onClick={() => setShowTasteBuds(false)}
                className="mt-4 w-full py-2 bg-purple-600 text-white rounded hover:bg-purple-700"
              >
                Got it
              </button>
            </div>
          </div>
        )}

        {!authUser ? (
          <MusicAuth onAuth={() => {}} />
        ) : (shapeLoading || !shapeChecked) ? (
          <div className="space-y-4">
            <div className="bg-gray-100 dark:bg-gray-800 p-4 rounded-lg">
              <p className="text-gray-700 dark:text-gray-300">Loading your music shape...</p>
            </div>
          </div>
        ) : !shape ? (
          <div className="space-y-4">
            {/* Abre intro for new users */}
            <div className="bg-gray-100 dark:bg-gray-800 p-4 rounded-lg">
              <p className="text-gray-700 dark:text-gray-300">
                Hey there! I'm <strong>Abre</strong>. Welcome to Shape Music. I'm going to help you discover your music shape - a multi-dimensional profile of how you experience music. Not what genres you like, but <em>how</em> you like music. Your need for complexity, your preference for raw vs polished production, your appetite for experimentation... that kind of thing.
              </p>
              <p className="text-gray-700 dark:text-gray-300 mt-3">
                To get started, just tell me some music you love. Artists, albums, songs - anything. The more variety, the better I can see your shape.
              </p>
            </div>
            <div>
              <label className="block text-sm font-medium mb-2">
                List some favorite music - artists, albums, songs, anything:
              </label>
              <textarea
                value={favorites}
                onChange={(e) => setFavorites(e.target.value)}
                className="w-full h-32 p-3 border rounded-lg bg-white dark:bg-gray-900 dark:border-gray-700"
                placeholder="e.g., Radiohead, Frank Ocean's Blonde, Kendrick Lamar, that one Bon Iver song..."
              />
            </div>
            {setupError ? (
              <div className="space-y-2">
                <p className="text-red-600 dark:text-red-400 text-sm">{setupError}</p>
                <button
                  onClick={retrySetup}
                  className="px-6 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700"
                >
                  Retry Setup
                </button>
              </div>
            ) : (
              <button
                onClick={captureShape}
                disabled={shapeLoading || !favorites.trim() || !appUserId}
                className="px-6 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {shapeLoading ? 'Analyzing...' : !appUserId ? 'Setting up...' : 'Capture My Music Shape'}
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-6">
            {/* Chat Interface */}
            <div className="border dark:border-gray-700 rounded-lg overflow-hidden">
              <div ref={chatContainerRef} className="h-72 overflow-y-auto p-4 space-y-3">
                {chatMessages.map((msg, i) => (msg.role === 'user' && msg.content.startsWith(OUTCOME_MESSAGE_PREFIX)) ? null : (
                  <div
                    key={i}
                    className={`p-3 rounded-lg ${
                      msg.role === 'user'
                        ? 'bg-purple-100 dark:bg-purple-900 ml-8'
                        : 'bg-gray-100 dark:bg-gray-800 mr-8'
                    }`}
                  >
                    {msg.content}
                  </div>
                ))}
                {chatLoading && (
                  <div className="bg-gray-100 dark:bg-gray-800 p-3 rounded-lg mr-8">
                    {chatSlow
                      ? "Still working, this usually means I'm looking up a song I don't know well."
                      : 'Thinking...'}
                  </div>
                )}
              </div>
              <div className="border-t dark:border-gray-700 p-3 flex gap-2">
                <input
                  type="text"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && sendMessage()}
                  placeholder="Ask for recommendations, share what you're listening to..."
                  className="flex-1 p-2 border rounded bg-white dark:bg-gray-900 dark:border-gray-700"
                />
                <button
                  onClick={sendMessage}
                  disabled={chatLoading || !input.trim()}
                  className="px-4 py-2 bg-purple-600 text-white rounded hover:bg-purple-700 disabled:opacity-50"
                >
                  Send
                </button>
                <button
                  onClick={startNewConversation}
                  className="px-3 py-2 text-gray-500 hover:text-gray-700 dark:hover:text-gray-300 text-sm"
                  title="Start fresh conversation"
                >
                  New
                </button>
              </div>

              {/* Active Predictions Strip */}
              <ActivePredictions
                predictions={activePredictions}
                onLockIn={handleLockIn}
                onDismiss={handleDismiss}
                onRecordOutcome={handleRecordOutcome}
                onDelete={handleDeletePrediction}
              />
            </div>

            {/* Prediction History */}
            {completedPredictions.length > 0 && (
              <div className="border dark:border-gray-700 rounded-lg overflow-hidden">
                <button
                  onClick={() => setHistoryExpanded(!historyExpanded)}
                  className="w-full px-4 py-3 flex justify-between items-center bg-gray-50/90 dark:bg-gray-800/90 hover:bg-gray-100 dark:hover:bg-gray-700"
                >
                  <span className="font-medium">
                    Prediction History ({completedPredictions.length})
                  </span>
                  <span className="text-gray-500">
                    {historyExpanded ? '?' : '?'}
                  </span>
                </button>

                {historyExpanded && (
                  <div className="bg-white/90 dark:bg-gray-900/90">
                    <div className="max-h-64 overflow-y-auto">
                      <table className="w-full text-sm">
                        <thead className="bg-gray-100 dark:bg-gray-700 sticky top-0">
                          <tr>
                            <th className="px-4 py-2 text-left">Title</th>
                            <th className="px-4 py-2 text-center">Type</th>
                            <th className="px-4 py-2 text-center">Prob</th>
                            <th className="px-4 py-2 text-center">Outcome</th>
                            <th className="px-4 py-2 text-right">Date</th>
                          </tr>
                        </thead>
                        <tbody>
                          {completedPredictions.map((pred) => (
                            <tr key={pred.id} className="border-t dark:border-gray-700">
                              <td className="px-4 py-2">{pred.title}</td>
                              <td className="px-4 py-2 text-center text-gray-500 capitalize text-xs">
                                {pred.content_type.replace('_', ' ')}
                              </td>
                              <td className="px-4 py-2 text-center">{pred.hit_probability}%</td>
                              <td className="px-4 py-2 text-center">
                                <span className={`px-2 py-1 rounded text-xs ${
                                  pred.outcome === 'hit'
                                    ? 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200'
                                    : pred.outcome === 'miss'
                                    ? 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200'
                                    : 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200'
                                }`}>
                                  {pred.outcome === 'hit' ? 'Hit' : pred.outcome === 'miss' ? 'Miss' : '~ Fence'}
                                </span>
                              </td>
                              <td className="px-4 py-2 text-right text-gray-500 text-xs">
                                {new Date(pred.completed_at).toLocaleDateString()}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    {/* Calibration Summary */}
                    <div className="px-4 py-3 bg-gray-50 dark:bg-gray-800 border-t dark:border-gray-700 text-sm">
                      {(() => {
                        // completedPredictions is newest first (database order, new outcomes prepended),
                        // the same order Abre's stats use.
                        const summary = summarizeOutcomes(
                          completedPredictions.map(p => ({ outcome: p.outcome, hitProbability: p.hit_probability }))
                        )
                        const { total, effectiveHits } = summary

                        if (total === 0) {
                          return <span className="text-gray-500">No outcomes yet</span>
                        }

                        const weightedRate = Math.round((summary.weightedAccuracy ?? 0) * 100)
                        const rawRate = Math.round((summary.accuracy ?? 0) * 100)
                        const weightedAvgPrediction = Math.round((summary.weightedAvgPredicted ?? 0) * 100)

                        // Need at least 10 predictions to assess calibration
                        const canAssessCalibration = total >= 10
                        const calibrationDiff = weightedAvgPrediction - weightedRate

                        return (
                          <div className="space-y-1">
                            <div>
                              <strong>{weightedRate}%</strong> hit rate, weighted to recent predictions
                            </div>
                            <div className="text-xs text-gray-500">
                              All time: {effectiveHits} of {total} ({rawRate}%). Fences count half; a prediction {HIT_RATE_HALF_LIFE} back counts half as much as the latest.
                            </div>
                            <div className="text-xs text-gray-500">
                              Avg prediction: {weightedAvgPrediction}% - Actual: {weightedRate}%
                              {canAssessCalibration && (
                                Math.abs(calibrationDiff) <= 10
                                  ? ' - Well calibrated!'
                                  : calibrationDiff > 0
                                  ? ' - Predictions running hot'
                                  : ' - Predictions running cold'
                              )}
                            </div>
                            {summary.weightedBrier !== null && (
                              <div className="text-xs text-gray-500">
                                Brier score: {summary.weightedBrier.toFixed(3)} recent, {(summary.brier ?? 0).toFixed(3)} all time (0 is perfect; always saying 50% scores 0.250)
                              </div>
                            )}
                            {(() => {
                              const overall = systemCalibration?.find(r => r.predictorVersion === 'all' && r.part === 'stated')
                              if (!overall) return null
                              const partNames: Record<string, string> = { stated: 'shown', blend: 'blend', claude: "Claude's judgment", shape: 'shape match', listeners: 'similar listeners' }
                              const versions = Array.from(new Set(
                                (systemCalibration || []).map(r => r.predictorVersion).filter(v => v !== 'all')
                              )).sort()
                              return (
                                <div className="text-xs text-gray-500">
                                  Whole system: Brier {overall.brier.toFixed(3)} across {overall.count} ratings from {overall.listeners} {overall.listeners === 1 ? 'listener' : 'listeners'}
                                  {versions.map(v => {
                                    const rows = (systemCalibration || []).filter(r => r.predictorVersion === v)
                                    const parts = rows.filter(r => r.part !== 'stated')
                                    const shown = rows.find(r => r.part === 'stated')
                                    const detail = parts.length > 0
                                      ? parts.map(r => `${partNames[r.part]} ${r.brier.toFixed(3)}${r.count !== (shown?.count ?? r.count) ? ` (${r.count})` : ''}`).join(' · ')
                                      : `${shown?.brier.toFixed(3) ?? ''}`
                                    return <div key={v}>{v} ({shown?.count ?? 0} rated): {detail}</div>
                                  })}
                                </div>
                              )
                            })()}
                            {componentCalibration && componentCalibration.length > 0 && (
                              <div className="text-xs text-gray-500">
                                Calculated hit chances, Brier by part ({componentCalibration[0].count} rated):{' '}
                                {componentCalibration
                                  .map(c => `${{ blend: 'blend', claude: "Claude's judgment", shape: 'shape match', listeners: 'similar listeners' }[c.part]} ${c.brier.toFixed(3)}${c.part !== 'blend' && c.count !== componentCalibration[0].count ? ` (${c.count})` : ''}`)
                                  .join(' · ')}
                              </div>
                            )}
                          </div>
                        )
                      })()}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Shape Bars Display */}
            <div className={`p-4 rounded-lg transition-colors duration-300 ${
              shapeUpdated
                ? 'bg-purple-100 dark:bg-purple-900 ring-2 ring-purple-500'
                : 'bg-gray-100/80 dark:bg-gray-800/80'
            }`}>
              <div className="flex justify-between items-center mb-3">
                <h2 className="font-semibold">Your Music Shape</h2>
                {shapeUpdated && (
                  <span className="text-xs bg-purple-500 text-white px-2 py-1 rounded">
                    Updated!
                  </span>
                )}
              </div>
              <div className="space-y-2">
                {shape.dimensions && Object.entries(shape.dimensions).map(([key, value]: [string, any]) => (
                  <div key={key} className="flex items-center gap-2">
                    <span className="text-sm w-40 capitalize">{key.replace(/_/g, ' ')}</span>
                    <div className="flex-1 h-2 bg-gray-300 dark:bg-gray-600 rounded">
                      <div
                        className="h-full bg-purple-600 rounded"
                        style={{ width: `${(value / 10) * 100}%` }}
                      />
                    </div>
                    <span className="text-sm w-6 text-right">{value}</span>
                  </div>
                ))}
              </div>
            </div>

            {/* Taste Buds Table */}
            {appUserId && (
              <TasteBudsTable
                userId={appUserId}
                userShape={shape.dimensions}
                appType={APP_TYPE}
              />
            )}
          </div>
        )}
      </motion.div>
    </main>
  )
}
