import { firebaseAuth } from './firebase'

export async function callFirebaseApi(
  action: string,
  data: Record<string, unknown> = {},
): Promise<void> {
  const user = firebaseAuth?.currentUser
  if (!user) throw new Error('Sign in before saving changes.')

  const token = await user.getIdToken()
  const response = await fetch('/api/manifer', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action, ...data }),
  })

  let result: { error?: string } = {}
  try {
    result = await response.json() as { error?: string }
  } catch {
    throw new Error('The server returned a response MANIFER could not read.')
  }
  if (!response.ok) throw new Error(result.error || 'The server could not save this change.')
}
