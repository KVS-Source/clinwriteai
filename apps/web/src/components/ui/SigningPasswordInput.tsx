// The password box for signing (Submit for review, Mark review done, Approve & E-sign, the E-Signature page).
//
// Signing re-asks for the password the signer is logged in with. A real password input makes the browser offer its
// saved logins there, and fill a saved e-mail into the text box above it (the section search): on a shared machine,
// or after switching account, that shows other people's accounts. autocomplete="off"/"new-password" doesn't stop it:
// Chrome and Edge ignore both on password fields. So this is a text input drawn as dots (-webkit-text-security),
// which no browser treats as a login form, plus the "ignore" hints of the common password managers. Where that CSS
// isn't supported (Firefox) it falls back to a normal password input, so the text is never shown in the clear.

import { forwardRef, type CSSProperties, type InputHTMLAttributes } from 'react'
import { useTranslation } from 'react-i18next'

const CAN_MASK = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('-webkit-text-security', 'disc')

/** The eye button for a signing password box. Put it with the input in a `relative` wrapper, and give the input `pr-10`. */
export function RevealPasswordButton({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={t(shown ? 'page.reviewer_view.identity_hide_password' : 'page.reviewer_view.identity_show_password')}
      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:text-slate-700"
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />
        {!shown && <line x1="3" y1="3" x2="21" y2="21" />}
      </svg>
    </button>
  )
}

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'autoComplete'> & {
  /** Show the characters (the eye button next to the box). */
  reveal?: boolean
}

export const SigningPasswordInput = forwardRef<HTMLInputElement, Props>(function SigningPasswordInput({ reveal = false, name, style, ...rest }, ref) {
  const masked = !reveal
  return (
    <input
      ref={ref}
      type={masked && !CAN_MASK ? 'password' : 'text'}
      name={name ?? 'signing-confirmation'}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      data-lpignore="true"
      data-1p-ignore="true"
      data-bwignore="true"
      data-form-type="other"
      style={{ ...(masked && CAN_MASK ? ({ WebkitTextSecurity: 'disc' } as CSSProperties) : null), ...style }}
      {...rest}
    />
  )
})
