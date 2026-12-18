import { registerRemoteCommands } from './commands.js'
import { LocalDownloadService } from './local-download.js'
import { LocalFilePicker } from './local-pick.js'
import { registerRoutes } from './routes.js'
import { RemoteWorkspaceService } from './service.js'

export const name = '@x-man007/dsh-remote-workspace'
export const inject: string[] = []

function disposeAll(disposers: Array<() => unknown>): void {
  for (const dispose of disposers) {
    try {
      void dispose()
    } catch {
      // service already torn down
    }
  }
}

export function apply(ctx: any): void {
  // The managed remote runtime has no control plane: a copy of this plugin installed there must not
  // expose local machine management to the remote agents.
  if (process.env.DSH_REMOTE_WORKSPACE_RUNTIME === '1') return

  const service = new RemoteWorkspaceService(ctx)
  const picker = new LocalFilePicker()
  const downloader = new LocalDownloadService()

  ctx.effect(
    () => () => {
      picker.dispose()
      downloader.dispose()
      service.dispose()
    },
    'dsh-remote-workspace: dispose',
  )

  // The /api channel exists only in Web/Desktop compositions; headless profiles load silently.
  ctx.inject(['connection'], (inner: any) => {
    inner.effect(() => {
      const routes = registerRoutes(service, picker, downloader)
      const disposers = routes.map((route) => inner.connection.fetch.register(route))
      return () => disposeAll(disposers)
    }, 'dsh-remote-workspace: routes')
  })

  // Agent tools exist only when the host composes a tool registry; load lazily so profiles without
  // @deepseek-ai/dsh-tools still load this plugin.
  ctx.inject(['tools'], (inner: any) => {
    inner.effect(() => {
      let disposed = false
      const disposers: Array<() => unknown> = []
      const toolsModule = '@deepseek-ai/dsh-tools'
      void import(toolsModule)
        .then(async (mod: any) => {
          const { registerRemoteTools } = await import('./tools.js')
          if (disposed) return
          if (typeof mod?.defineTool !== 'function') {
            throw new Error('@deepseek-ai/dsh-tools does not export defineTool')
          }
          disposers.push(...registerRemoteTools(inner, service, mod.defineTool))
        })
        .catch((error: unknown) => {
          console.warn('dsh-remote-workspace: failed to register agent tools:', error)
        })
      return () => {
        disposed = true
        disposeAll(disposers)
        disposers.length = 0
      }
    }, 'dsh-remote-workspace: tools')
  })

  // Slash commands exist only in interactive compositions that mount the commands registry.
  ctx.inject(['commands'], (inner: any) => {
    inner.effect(() => {
      try {
        const disposers = registerRemoteCommands(inner, service)
        return () => disposeAll(disposers)
      } catch (error) {
        console.warn('dsh-remote-workspace: failed to register /remote-workspace command:', error)
        return undefined
      }
    }, 'dsh-remote-workspace: commands')
  })
}
