import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

async function desktopInstallLocation(): Promise<string> {
  const root = process.env.SystemRoot
  if (!root || !path.isAbsolute(root)) return ''
  const powershell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // Query the current user's registered package. The versioned WindowsApps path changes on update.
  const query = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop |',
    "  Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' |",
    '  Select-Object -First 1 -ExpandProperty InstallLocation',
  ].join('\n')
  const { stdout } = await execFileAsync(
    powershell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', query],
    { timeout: 4000, windowsHide: true }
  )
  return stdout.trim()
}

async function isFile(file: string): Promise<boolean> {
  const info = await stat(file).catch(() => null)
  return info?.isFile() ?? false
}

export async function findWindowsCodex(
  searchPath = process.env.PATH ?? '',
  getInstallLocation = desktopInstallLocation
): Promise<string | null> {
  for (const entry of searchPath.split(';')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1')
    if (!path.isAbsolute(dir)) continue
    const candidate = path.join(dir, 'codex.exe')
    if (await isFile(candidate)) return candidate
  }

  const location = await getInstallLocation().catch(() => '')
  if (!path.isAbsolute(location)) return null
  const bundled = path.join(location, 'app', 'resources', 'codex.exe')
  return (await isFile(bundled)) ? bundled : null
}
