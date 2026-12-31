import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { withFileLock } from './file-lock.js'
import { MASK_KEY_BYTES } from './identity.js'
import { resolveMaskKeyPath, type PathOptions } from './paths.js'

// Windows ignores POSIX modes. Replace the DACL with one inheritable user-only grant
// on directories before writing anything inside. No key material enters the command.
async function restrictAccess(target: string, directory: boolean): Promise<void> {
  if (process.platform !== 'win32') {
    await chmod(target, directory ? 0o700 : 0o600)
    return
  }
  const script = `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object Security.AccessControl.${directory ? 'Directory' : 'File'}Security
    $acl.SetAccessRuleProtection($true, $false)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
      $sid, 'FullControl', '${directory ? 'ContainerInherit,ObjectInherit' : 'None'}', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $env:TOKTAKEN_ACL_PATH -AclObject $acl
  `
  await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, TOKTAKEN_ACL_PATH: target },
    windowsHide: true,
  })
}

async function privateDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw new Error('Invalid privacy directory')
  await restrictAccess(dir, true)
}

/** Read or exclusively create one raw 32-byte key per stable local upstream ID. */
export async function loadOrCreateMaskKey(
  upstreamId: string,
  options: PathOptions = {}
): Promise<Uint8Array> {
  const file = resolveMaskKeyPath(upstreamId, options)
  const dir = path.dirname(file)
  try {
    await privateDirectory(path.dirname(dir))
    await privateDirectory(dir)
    return await withFileLock(file + '.lock', async () => {
      const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (!info) {
        const key = randomBytes(MASK_KEY_BYTES)
        await writeFile(file, key, { mode: 0o600, flag: 'wx' })
        await restrictAccess(file, false)
        return key
      }
      if (!info.isFile() || info.nlink !== 1 || info.size !== MASK_KEY_BYTES) {
        throw new Error('Invalid mask key file')
      }
      await restrictAccess(file, false)
      const key = await readFile(file)
      if (key.length !== MASK_KEY_BYTES) throw new Error('Invalid mask key length')
      return key
    })
  } catch {
    throw new Error('Cannot safely load or create the local mask key')
  }
}
