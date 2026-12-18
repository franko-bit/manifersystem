import { firebaseAuth } from './firebase'
import { userFriendlyError } from './errors'

export async function callFirebaseApi(
  action: string,
  data: Record<string, unknown> = {},
): Promise<void> {
  const user = firebaseAuth?.currentUser
  if (!user) throw new Error('Sign in before saving changes.')

  const token = await user.getIdToken()
  let response: Response
  try {
    response = await fetch('/api/manifer', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action, ...data }),
    })
  } catch (error) {
    throw new Error(userFriendlyError(error))
  }

  let result: { error?: string } = {}
  try {
    result = await response.json() as { error?: string }
  } catch {
    throw new Error('MANIFER received an unreadable response from the server. Refresh the page and try again.')
  }
  if (!response.ok) throw new Error(userFriendlyError(result.error || 'The server could not save this change.'))
}
