import { useState } from 'react'
import { gui } from '../lib/api'
import { readableError } from '../lib/errors'
import { InlineError } from '../lib/field'
import { GuiMark } from '../lib/gui-mark'
import { Button, Spinner } from '../lib/ui'

const CANCELLED = 'Sign-in was cancelled.'

/** A usegui.com help page that a sign-in error ends with (secure-storage.ts `KEYRING_HELP`). */
const HELP = /(https:\/\/usegui\.com\/\S*[^\s.,])/

/** Why sign-in didn't start or finish, with the help page it names as a link. */
export function SignInError({ message }: { message: string }) {
  const [before, help, after] = message.split(HELP)
  return (
    <InlineError>
      {before}
      {help && (
        <a
          className="font-medium underline underline-offset-2"
          href={help}
          target="_blank"
          rel="noreferrer"
        >
          {help.replace('https://', '')}
        </a>
      )}
      {after}
    </InlineError>
  )
}

/**
 * The start screen until there's a Gui account. Signing in happens in the browser, on WorkOS
 * AuthKit (Google, GitHub, or email); once it's done, main tells every window and this
 * goes away.
 */
export function SignIn() {
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const signIn = () => {
    setError(null)
    setWaiting(true)
    gui.accountSignIn().catch((err: unknown) => {
      const message = readableError(err)
      if (message !== CANCELLED) setError(message)
      setWaiting(false)
    })
  }

  const cancel = () => {
    setError(null)
    setWaiting(false)
    void gui.cancelAccountSignIn().catch(() => undefined)
  }

  return (
    <div className="flex w-full max-w-sm flex-col gap-6">
      <div className="flex flex-col gap-1">
        <GuiMark className="mb-4" />
        <h1 className="text-title font-semibold">Sign in to Gui</h1>
        <p className="text-pretty text-muted">Sign in with Google, GitHub, or your email.</p>
      </div>

      {waiting ? (
        <div className="flex flex-col gap-3">
          <p role="status" className="flex items-center gap-2 text-muted">
            <Spinner />
            Continue in your browser to sign in…
          </p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={signIn}>Open browser again</Button>
            <Button variant="ghost" onClick={cancel}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button variant="primary" size="lg" className="self-start" onClick={signIn}>
          Sign in
        </Button>
      )}

      {error && <SignInError message={error} />}

      <div className="pt-4">
        <p className="text-pretty text-small text-subtle">
          By continuing, you agree to Gui’s{' '}
          <a
            className="relative rounded-sm text-accent-text underline-offset-2 before:absolute before:-inset-1 hover:underline active:opacity-70 active:transition-none transition-opacity"
            href="https://usegui.com/terms"
            target="_blank"
            rel="noreferrer"
          >
            Terms
          </a>{' '}
          and{' '}
          <a
            className="relative rounded-sm text-accent-text underline-offset-2 before:absolute before:-inset-1 hover:underline active:opacity-70 active:transition-none transition-opacity"
            href="https://usegui.com/privacy"
            target="_blank"
            rel="noreferrer"
          >
            Privacy policy
          </a>
          .
        </p>
      </div>
    </div>
  )
}
