import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { loadOrCreateMaskKey } from './mask-key.js'

// Checkpoints need reversible source IDs (including synthetic subagent cursors).
// This local-only encryption key is independent of every upstream's HMAC key.
export class LocalState {
  private key?: Promise<Uint8Array>

  constructor(private readonly configDir: string) {}

  private getKey() {
    return (this.key ??= loadOrCreateMaskKey('checkpoints', {
      env: { TOKTAKEN_CONFIG_DIR: this.configDir },
    }))
  }

  async encode(value: unknown): Promise<string> {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', await this.getKey(), nonce)
    const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
    return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64') + '\n'
  }

  async decode(raw: string): Promise<unknown> {
    const data = Buffer.from(raw, 'base64')
    const cipher = createDecipheriv('aes-256-gcm', await this.getKey(), data.subarray(0, 12))
    cipher.setAuthTag(data.subarray(12, 28))
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString())
  }
}
