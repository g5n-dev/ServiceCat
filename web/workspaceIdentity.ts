import type { State } from '../shared'
import type { User } from '../workspaceContracts'

export type Identity<View = State> = {
  user: User
  state: View
  logout: () => void
  online: boolean
  leaving: boolean
}
