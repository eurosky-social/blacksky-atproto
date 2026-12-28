import { ConnectError, type ConnectRouter } from '@connectrpc/connect'
import type { Logger } from 'pino'

/**
 * Logs what a dataplane method throws other than a ConnectError, with the
 * method's name, then throws it on unchanged.
 *
 * Connect answers such an error with code 13 and the message "internal
 * error", and logs nothing, so the AppView only ever saw "[internal] internal
 * error" with no hint of the cause. A ConnectError is raised on purpose (not
 * found, bad cursor, ...), so it stays unlogged.
 */
export const withErrorLog = <T extends object>(impl: T, logger: Logger): T => {
  const wrapped: Record<string, unknown> = {}
  for (const [method, handler] of Object.entries(impl)) {
    if (typeof handler !== 'function') {
      wrapped[method] = handler
      continue
    }
    wrapped[method] = async (...args: unknown[]) => {
      try {
        return await handler.apply(impl, args)
      } catch (err) {
        if (!(err instanceof ConnectError)) {
          logger.error({ err, method }, 'dataplane method failed')
        }
        throw err
      }
    }
  }
  return wrapped as T
}

/**
 * `router`, with the methods of each service it is given wrapped in
 * {@link withErrorLog}. Wrapping the router rather than the routes keeps the
 * route list in `index.ts` as Blacksky has it, so syncs merge cleanly.
 */
export const logErrors = (
  router: ConnectRouter,
  logger: Logger,
): ConnectRouter =>
  new Proxy(router, {
    get(target, prop, receiver) {
      if (prop !== 'service') return Reflect.get(target, prop, receiver)
      return (
        ...[service, impl, options]: Parameters<ConnectRouter['service']>
      ) => {
        target.service(service, withErrorLog(impl, logger), options)
        return receiver
      }
    },
  })
