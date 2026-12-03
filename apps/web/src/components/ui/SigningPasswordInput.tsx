// The password box for signing (Submit for review, Mark review done, Approve & E-sign, the E-Signature page).
//
// Signing re-asks for the password the signer is logged in with. A real password input makes the browser offer its
// saved logins there, and fill a saved e-mail into the text box above it (the section search): on a shared machine,
// or after switching account, that shows other people's accounts. autocomplete="off"/"new-password" doesn't stop it:
// Chrome and Edge ignore both on password fields. So this is a text input drawn as dots (-webkit-text-security),
// which no browser treats as a login form, plus the "ignore" hints of the common password managers. Where that CSS
// isn't supported (Firefox) it falls back to a normal password input, so the text is never shown in the clear.

import { forwardRef, type CSSProperties, type InputHTMLAttributes } from 'react'

const CAN_MASK = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('-webkit-text-security', 'disc')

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
