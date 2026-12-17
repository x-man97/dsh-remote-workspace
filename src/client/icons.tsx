import type { ReactElement } from 'react'

export function WorkspaceIcon(props: { size?: number; active?: boolean }): ReactElement {
  const size = props.size ?? 18
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.5" y="4" width="19" height="13" rx="2.2" />
      <path d="M8 20.5h8" />
      <path d="M12 17v3.5" />
      <path d="M9.5 8.2 7 10.5l2.5 2.3" />
      <path d="m14.5 8.2 2.5 2.3-2.5 2.3" />
    </svg>
  )
}

export function SettingsIcon(props: { size?: number; active?: boolean }): ReactElement {
  const size = props.size ?? 16
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.5" y="4" width="19" height="13" rx="2.2" />
      <path d="M8 20.5h8" />
      <path d="M12 17v3.5" />
      <circle cx="12" cy="10.5" r="3" />
    </svg>
  )
}
