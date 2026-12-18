type ErrorWithCode = {
  code?: unknown
  message?: unknown
}

const firebaseMessages: Record<string, string> = {
  'auth/email-already-in-use': 'This email already has a MANIFER account. Sign in or ask the Boss for help.',
  'auth/email-already-exists': 'This email already has a MANIFER account. Use another email address or check the existing account.',
  'auth/insufficient-permission': 'Firebase is not authorized to complete this request. Ask the system administrator to check the Firebase service account.',
  'auth/invalid-argument': 'Some account details are invalid. Check the information and try again.',
  'auth/invalid-credential': 'The email or password is incorrect. Check your details and try again.',
  'auth/invalid-email': 'Enter a valid email address and try again.',
  'auth/invalid-password': 'The password is not valid. Check it and try again.',
  'auth/internal-error': 'Firebase could not complete the request right now. Try again shortly.',
  'auth/invalid-login-credentials': 'The email or password is incorrect. Check your details and try again.',
  'auth/network-request-failed': 'MANIFER could not connect to Firebase. Check your internet connection and try again.',
  'auth/operation-not-allowed': 'Email and password sign-in is not enabled. Ask the Firebase administrator to enable it.',
  'auth/too-many-requests': 'There have been too many sign-in attempts. Wait a few minutes, then try again.',
  'auth/user-disabled': 'This account has been disabled. Ask the Boss to restore access.',
  'auth/user-not-found': 'No MANIFER account was found for this email. Check the email or ask the Boss for an account.',
  'auth/uid-already-exists': 'This user already has an account. Ask the Boss to check the existing MANIFER login.',
  'auth/weak-password': 'Choose a stronger password with at least 6 characters.',
  'auth/wrong-password': 'The password is incorrect. Check it and try again.',
  'firestore/failed-precondition': 'The database is not ready for this action. Ask the system administrator to check the Firebase setup.',
  'firestore/permission-denied': 'You do not have permission to do this. Ask the Boss to check your MANIFER role.',
  'firestore/resource-exhausted': 'The database is temporarily busy. Wait a moment and try again.',
  'firestore/unauthenticated': 'Your sign-in has expired. Sign in again, then retry.',
  'firestore/unavailable': 'MANIFER cannot reach the database right now. Check your connection and try again shortly.',
  'failed-precondition': 'The database is not ready for this action. Ask the system administrator to check the Firebase setup.',
  'permission-denied': 'You do not have permission to do this. Ask the Boss to check your MANIFER role.',
  'resource-exhausted': 'The database is temporarily busy. Wait a moment and try again.',
  'unauthenticated': 'Your sign-in has expired. Sign in again, then retry.',
  'unavailable': 'MANIFER cannot reach the database right now. Check your connection and try again shortly.',
}

const fallbackMessage = 'MANIFER could not complete that action. Check your connection and try again. If it keeps happening, ask the Boss for help.'

export function userFriendlyError(error: unknown): string {
  const value = error && typeof error === 'object' ? error as ErrorWithCode : null
  const message = typeof error === 'string'
    ? error.trim()
    : typeof value?.message === 'string'
      ? value.message.trim()
      : ''
  const code = typeof value?.code === 'string' ? value.code.toLowerCase() : ''
  const detectedCode = code || message.match(/(?:auth|firestore)\/[a-z-]+|(?:permission-denied|unauthenticated|unavailable)/i)?.[0]?.toLowerCase() || ''

  if (firebaseMessages[detectedCode]) return firebaseMessages[detectedCode]
  if (/email.*(?:already.*(?:use|exist)|in use)/i.test(message)) {
    return 'This email already has a MANIFER account. Sign in or ask the Boss for help.'
  }
  if (/password.*(?:at least|too weak|weak password)/i.test(message)) {
    return 'Choose a stronger password with at least 6 characters.'
  }
  if (/permission.?denied/i.test(message)) {
    return 'You do not have permission to do this. Ask the Boss to check your MANIFER role.'
  }
  if (/failed to fetch|network request failed|networkerror/i.test(message)) {
    return 'MANIFER could not connect to the server. Check your internet connection and try again.'
  }
  if (message && !/(?:FirebaseError|Firebase: Error \(|\b(?:auth|firestore)\/[a-z-]+\b)/i.test(message)) return message
  return fallbackMessage
}
