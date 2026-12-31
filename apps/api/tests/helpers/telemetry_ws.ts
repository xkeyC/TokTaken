import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { configProvider } from '@adonisjs/core'
import { CookieClient } from '@adonisjs/core/http'
import app from '@adonisjs/core/services/app'
import type { ResolvedSessionConfig } from '@adonisjs/session/types'
import { WebSocket } from 'ws'
import type User from '#models/user'

export async function resolveWsBaseUrl(): Promise<string> {
  const server = await app.container.make('server')
  const nodeServer = server.getNodeServer()
  if (!nodeServer) {
    throw new Error('Expected Node HTTP server to be running in functional suite')
  }
  const address = nodeServer.address() as AddressInfo
  const host =
    address.address === '::' || address.address === '0.0.0.0' ? '127.0.0.1' : address.address
  return `ws://${host}:${address.port}`
}

interface TestSessionCookieHandle {
  cookieHeader: string
  cleanup: () => Promise<void>
}

export async function createWebSessionCookie(user: User): Promise<TestSessionCookieHandle> {
  const [encryption, authManager] = await Promise.all([
    app.container.make('encryption'),
    app.container.make('auth.manager'),
  ])
  const sessionConfig = await configProvider.resolve<ResolvedSessionConfig>(
    app,
    app.config.get('session')
  )

  if (!sessionConfig) {
    throw new Error('Expected resolved session config')
  }

  const cookieClient = new CookieClient(encryption.use())
  const authData = await authManager
    .createAuthenticatorClient()
    .use('web')
    .authenticateAsClient(user)

  const sessionId = randomUUID()
  const signedSessionId = cookieClient.sign(sessionConfig.cookieName, sessionId)
  if (!signedSessionId) {
    throw new Error('Failed to sign session ID cookie')
  }

  const cookies = [`${sessionConfig.cookieName}=${encodeURIComponent(signedSessionId)}`]
  const sessionValues = (authData.session ?? {}) as Record<string, any>

  if (sessionConfig.store === 'cookie') {
    const encryptedValues = cookieClient.encrypt(sessionId, sessionValues)
    if (!encryptedValues) {
      throw new Error('Failed to encrypt cookie session store payload')
    }
    cookies.push(`${sessionId}=${encodeURIComponent(encryptedValues)}`)
    return {
      cookieHeader: cookies.join('; '),
      cleanup: async () => {},
    }
  }

  const storeFactory = sessionConfig.stores[sessionConfig.store]
  const store = storeFactory(null as never, sessionConfig)
  await store.write(sessionId, sessionValues)

  return {
    cookieHeader: cookies.join('; '),
    cleanup: async () => {
      await store.destroy(sessionId)
    },
  }
}

export class WsMessageQueue<T> {
  readonly #messages: T[] = []
  readonly #waiters: Array<{
    predicate: (msg: T) => boolean
    resolve: (msg: T) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
  }> = []

  constructor(readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString('utf8')) as T
      const waiterIndex = this.#waiters.findIndex((w) => w.predicate(parsed))
      if (waiterIndex >= 0) {
        const waiter = this.#waiters.splice(waiterIndex, 1)[0]!
        clearTimeout(waiter.timer)
        waiter.resolve(parsed)
      } else {
        this.#messages.push(parsed)
      }
    })
  }

  next(predicate: (msg: T) => boolean = () => true, timeoutMs = 4000): Promise<T> {
    const bufferedIndex = this.#messages.findIndex(predicate)
    if (bufferedIndex >= 0) {
      return Promise.resolve(this.#messages.splice(bufferedIndex, 1)[0]!)
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.#waiters.findIndex((w) => w.timer === timer)
        if (idx >= 0) {
          this.#waiters.splice(idx, 1)
        }
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for WebSocket message`))
      }, timeoutMs)

      this.#waiters.push({ predicate, resolve, reject, timer })
    })
  }

  drain(): T[] {
    return this.#messages.splice(0, this.#messages.length)
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return
    }
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve())
      this.ws.close()
    })
  }
}

export async function connectWs<T>(
  url: string,
  headers: Record<string, string> = {}
): Promise<WsMessageQueue<T>> {
  const ws = new WebSocket(url, { headers })
  const queue = new WsMessageQueue<T>(ws)

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('unexpected-response', (_req, res) => {
      reject(new Error(`Unexpected HTTP status ${res.statusCode}`))
    })
    ws.once('error', (err) => reject(err))
  })

  return queue
}

export async function expectUpgradeStatus(
  url: string,
  headers: Record<string, string> = {}
): Promise<number> {
  const ws = new WebSocket(url, { headers })
  return new Promise<number>((resolve, reject) => {
    ws.once('unexpected-response', (_req, res) => {
      res.resume()
      ws.terminate()
      resolve(res.statusCode ?? 0)
    })
    ws.once('open', () => {
      ws.close()
      reject(new Error('Expected WebSocket upgrade to fail, but connection opened'))
    })
    ws.once('error', (err) => reject(err))
  })
}
