import { App } from './App'
import { SettingsIcon, WorkspaceIcon } from './icons'
import { installI18n, t } from './i18n'
import { RemoteShell } from './RemoteShell'
import { SettingsSection } from './SettingsSection'
import { installStyles } from './styles'
import { PANEL_ID } from '../shared/types'

export const name = '@x-man007/dsh-remote-workspace'
export const inject = ['slots', 'locale']

export function apply(ctx: any): void {
  ctx.effect(() => installI18n(ctx.locale), 'dsh-remote-workspace: locale')
  ctx.effect(() => installStyles(), 'dsh-remote-workspace: styles')

  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: PANEL_ID }, App),
  )
  // Root-scoped shell: the remote tab bar / webviews / operation panel stay mounted across
  // local main-panel switches (conversation, plugins, settings…).
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register({ name: 'shell.overlay', id: 'dsh-remote-workspace.shell' }, RemoteShell),
  )
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      { name: 'sidebar.panellist', id: PANEL_ID, order: 35, label: () => t('nav.remoteWorkspace') },
      function RemoteWorkspacePanelIcon(props: { size?: number }) {
        return <WorkspaceIcon size={props.size ?? 18} />
      },
    ),
  )
  ctx.slots.inject('settings.section', () => {
    ctx.slots.register(
      { name: 'settings.section', id: 'remote-workspace', order: 46, label: () => t('nav.remoteWorkspace') },
      SettingsSection,
    )
    return undefined
  })
  ctx.slots.inject('settings.section.icon', () => {
    ctx.slots.register({ name: 'settings.section.icon', id: 'remote-workspace' }, SettingsIcon)
    return undefined
  })
}
