import { registerRoutes } from './routes.js'
import { RemoteWorkspaceService } from './service.js'

export const name = '@x-man007/dsh-remote-workspace'
export const inject: string[] = []

export function apply(ctx: any): void {
  const service = new RemoteWorkspaceService(ctx)

  ctx.effect(
    () => () => {
      service.dispose()
    },
    'dsh-remote-workspace: dispose',
  )

  // The /api channel exists only in Web/Desktop compositions; headless profiles load silently.
  ctx.inject(['connection'], (inner: any) => {
    inner.effect(() => {
      const routes = registerRoutes(service)
      const disposers = routes.map((route) => inner.connection.fetch.register(route))
      return () => {
        for (const dispose of disposers) {
          try {
            void dispose()
          } catch {
            // connection already torn down
          }
        }
      }
    }, 'dsh-remote-workspace: routes')
  })
}
