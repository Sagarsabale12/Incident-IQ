import { z } from 'zod'

export const nameMaxLength = 80
export const emailMaxLength = 254
export const passwordMinLength = 12
export const passwordMaxLength = 128
export const passwordHelp = 'Use at least 12 characters, including uppercase and lowercase letters, a number, and a symbol.'

const name = z.string().trim().min(1, 'Enter a name.').max(nameMaxLength)
  .refine((value) => !/\p{Cc}/u.test(value), 'Remove control characters from the name.')
  .transform((value) => value.normalize('NFC').replace(/\s+/gu, ' '))

export const accountEmail = z.string().trim().toLowerCase().pipe(
  z.email({ error: 'Enter a valid email address.' }).max(emailMaxLength),
)

export const registrationInput = z.strictObject({
  firstName: name,
  lastName: name,
  email: accountEmail,
  role: z.enum(['requester', 'agent'], { error: 'Select a valid account role.' }),
  password: z.string().min(passwordMinLength, passwordHelp).max(passwordMaxLength)
    .refine((value) => /\p{Lu}/u.test(value) && /\p{Ll}/u.test(value)
      && /\p{Nd}/u.test(value) && /[\p{P}\p{S}]/u.test(value), passwordHelp),
  confirmPassword: z.string().max(passwordMaxLength),
}).refine((input) => input.password === input.confirmPassword, {
  path: ['confirmPassword'],
  message: 'Passwords do not match.',
})
