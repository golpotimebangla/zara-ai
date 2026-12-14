import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { GEMINI_CHAT_MODEL, isGeminiConfigured, withGeminiKeyFailover } from '../gemini.js';
import { getStore, makeId, saveStore } from '../store.js';
import type {
  PcActionRecord,
  PcAutomationStep,
  PcControlPermissionsConfig,
  PcControlStatus,
  PcEnvironmentInfo,
  PcInstalledApp,
  PcRunningWindow,
} from '../../src/types.js';

const execFileAsync = promisify(execFile);

const IS_WINDOWS = process.platform === 'win32';

const PROTECTED_PROCESS_NAMES = new Set([
  'csrss',
  'wininit',
  'lsass',
  'smss',
  'services',
  'svchost',
  'winlogon',
  'dwm',
  'system',
  'idle',
  'registry',
  'explorer',
  'systemd',
  'init',
  'launchd',
  'kernel_task',
]);

const BUILTIN_WINDOWS_APPS: PcInstalledApp[] = [
  { name: 'Notepad', launchTarget: 'notepad.exe', source: 'builtin' },
  { name: 'Calculator', launchTarget: 'calc.exe', source: 'builtin' },
  { name: 'Paint', launchTarget: 'mspaint.exe', source: 'builtin' },
  { name: 'File Explorer', launchTarget: 'explorer.exe', source: 'builtin' },
  { name: 'Command Prompt', launchTarget: 'cmd.exe', source: 'builtin' },
  { name: 'Windows PowerShell', launchTarget: 'powershell.exe', source: 'builtin' },
  { name: 'Task Manager', launchTarget: 'taskmgr.exe', source: 'builtin' },
  { name: 'Snipping Tool', launchTarget: 'snippingtool.exe', source: 'builtin' },
  { name: 'WordPad / Write', launchTarget: 'write.exe', source: 'builtin' },
];

const APP_ALIAS_MAP: Record<string, string[]> = {
  notepad: ['notepad', 'notepad.exe'],
  calculator: ['calc', 'calculator', 'calc.exe'],
  calc: ['calc', 'calculator', 'calc.exe'],
  paint: ['paint', 'mspaint', 'mspaint.exe'],
  chrome: ['google chrome', 'chrome', 'chrome.exe'],
  edge: ['microsoft edge', 'msedge', 'msedge.exe'],
  firefox: ['mozilla firefox', 'firefox', 'firefox.exe'],
  word: ['word', 'microsoft word', 'winword', 'winword.exe'],
  excel: ['excel', 'microsoft excel', 'excel.exe'],
  powerpoint: ['powerpoint', 'microsoft powerpoint', 'powerpnt', 'powerpnt.exe'],
  photoshop: ['adobe photoshop', 'photoshop', 'photoshop.exe'],
  premiere: ['adobe premiere', 'premiere pro', 'adobe premiere pro.exe'],
  illustrator: ['adobe illustrator', 'illustrator', 'illustrator.exe'],
  vscode: ['visual studio code', 'vs code', 'code', 'code.exe'],
  vlc: ['vlc media player', 'vlc', 'vlc.exe'],
  obs: ['obs studio', 'obs64', 'obs64.exe', 'obs32.exe'],
  explorer: ['file explorer', 'explorer', 'explorer.exe'],
  terminal: ['windows terminal', 'wt', 'powershell', 'cmd'],
  whatsapp: ['whatsapp'],
  telegram: ['telegram', 'telegram desktop'],
  discord: ['discord'],
  spotify: ['spotify'],
};

function recordPcAction(entry: Omit<PcActionRecord, 'id' | 'createdAt'>): PcActionRecord {
  const db = getStore();
  const record: PcActionRecord = {
    id: makeId('pc'),
    createdAt: new Date().toISOString(),
    ...entry,
  };
  db.pcControl.actionLogs.unshift(record);
  db.pcControl.actionLogs = db.pcControl.actionLogs.slice(0, 60);
  saveStore();
  return record;
}

export function getPcPermissions(): PcControlPermissionsConfig {
  return getStore().pcControl.permissions;
}

export function updatePcPermissions(
  patch: Partial<PcControlPermissionsConfig>,
): PcControlPermissionsConfig {
  const db = getStore();
  const cur = db.pcControl.permissions;
  db.pcControl.permissions = {
    pcControlEnabled:
      typeof patch.pcControlEnabled === 'boolean' ? patch.pcControlEnabled : cur.pcControlEnabled,
    allowAppLaunchAndClose:
      typeof patch.allowAppLaunchAndClose === 'boolean'
        ? patch.allowAppLaunchAndClose
        : cur.allowAppLaunchAndClose,
    allowGuiAutomation:
      typeof patch.allowGuiAutomation === 'boolean' ? patch.allowGuiAutomation : cur.allowGuiAutomation,
    allowFileSystem:
      typeof patch.allowFileSystem === 'boolean' ? patch.allowFileSystem : cur.allowFileSystem,
    allowTerminalCommands:
      typeof patch.allowTerminalCommands === 'boolean'
        ? patch.allowTerminalCommands
        : cur.allowTerminalCommands,
  };
  saveStore();
  return db.pcControl.permissions;
}

function assertPermission(flag: keyof PcControlPermissionsConfig, label: string): void {
  const perms = getPcPermissions();
  if (!perms.pcControlEnabled) {
    throw new Error('PC Control master switch is currently disabled in PC Control Hub.');
  }
  if (!perms[flag]) {
    throw new Error(`Permission "${label}" is disabled in PC Control Hub.`);
  }
}

async function execPowerShellEncoded(
  scriptBody: string,
  payload?: unknown,
  timeoutMs = 20_000,
): Promise<{ stdout: string; stderr: string }> {
  if (!IS_WINDOWS) {
    throw new Error('Windows PowerShell engine is only available when running on Windows PC.');
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload ?? {}), 'utf8').toString('base64');
  const fullScript = [
    '$ErrorActionPreference = "Stop"',
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    `$payloadJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${payloadB64}'))`,
    '$payload = if ($payloadJson) { $payloadJson | ConvertFrom-Json } else { $null }',
    scriptBody,
  ].join('\n');

  const encodedCommand = Buffer.from(fullScript, 'utf16le').toString('base64');
  const { stdout, stderr } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand],
    {
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
    },
  );
  return {
    stdout: String(stdout || '').trim(),
    stderr: String(stderr || '').trim(),
  };
}

export async function getPcEnvironmentInfo(): Promise<PcEnvironmentInfo> {
  const homeDir = os.homedir();
  const userInfo = os.userInfo();
  const info: PcEnvironmentInfo = {
    platform: process.platform,
    isWindows: IS_WINDOWS,
    hostname: os.hostname(),
    username: userInfo.username || 'user',
    arch: process.arch,
    totalMemoryGb: Number((os.totalmem() / (1024 ** 3)).toFixed(1)),
    freeMemoryGb: Number((os.freemem() / (1024 ** 3)).toFixed(1)),
    homeDir,
    desktopDir: path.join(homeDir, 'Desktop'),
    documentsDir: path.join(homeDir, 'Documents'),
    downloadsDir: path.join(homeDir, 'Downloads'),
  };

  if (IS_WINDOWS) {
    try {
      const { stdout } = await execPowerShellEncoded(`
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type @"
          using System;
          using System.Runtime.InteropServices;
          public class ZaraDpi {
            [DllImport("user32.dll")]
            public static extern bool SetProcessDPIAware();
          }
"@
        [void][ZaraDpi]::SetProcessDPIAware()
        $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        @{ width = $bounds.Width; height = $bounds.Height } | ConvertTo-Json -Compress
      `, {}, 8000);
      const parsed = JSON.parse(stdout) as { width?: number; height?: number };
      if (parsed.width && parsed.height) {
        info.screenWidth = parsed.width;
        info.screenHeight = parsed.height;
      }
    } catch {
      // Screen bounds optional
    }
  }
  return info;
}

export async function getPcStatus(): Promise<PcControlStatus> {
  const db = getStore();
  return {
    environment: await getPcEnvironmentInfo(),
    permissions: db.pcControl.permissions,
    recentLogs: db.pcControl.actionLogs.slice(0, 25),
  };
}

export async function listInstalledApps(query?: string): Promise<PcInstalledApp[]> {
  assertPermission('allowAppLaunchAndClose', 'App Launch & Close');
  const needle = String(query || '').trim().toLowerCase();
  const map = new Map<string, PcInstalledApp>();

  const addApp = (app: PcInstalledApp) => {
    const cleanName = app.name.trim();
    if (!cleanName) return;
    const key = cleanName.toLowerCase();
    if (!map.has(key)) {
      map.set(key, { ...app, name: cleanName });
    }
  };

  if (IS_WINDOWS) {
    for (const builtin of BUILTIN_WINDOWS_APPS) addApp(builtin);

    try {
      const { stdout } = await execPowerShellEncoded(`
        $apps = @()
        try {
          Get-StartApps | ForEach-Object {
            if ($_.Name -and $_.AppID) {
              $apps += [PSCustomObject]@{
                name = $_.Name
                appId = $_.AppID
                launchTarget = "shell:AppsFolder\\" + $_.AppID
                source = "start_apps"
              }
            }
          }
        } catch {}

        $regPaths = @(
          "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*",
          "HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*",
          "HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*"
        )
        foreach ($rp in $regPaths) {
          try {
            Get-ItemProperty $rp -ErrorAction SilentlyContinue | ForEach-Object {
              $dn = $_.DisplayName
              if ($dn -and ($_.InstallLocation -or $_.DisplayIcon)) {
                $target = if ($_.DisplayIcon) { ($_.DisplayIcon -replace ',\\d+$','').Trim('"') } else { $_.InstallLocation }
                $apps += [PSCustomObject]@{
                  name = $dn
                  appId = ""
                  launchTarget = $target
                  source = "registry"
                }
              }
            }
          } catch {}
        }

        $smDirs = @(
          [Environment]::GetFolderPath("CommonPrograms"),
          [Environment]::GetFolderPath("Programs")
        ) | Where-Object { $_ -and (Test-Path $_) }
        foreach ($dir in $smDirs) {
          try {
            Get-ChildItem -Path $dir -Filter "*.lnk" -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
              $apps += [PSCustomObject]@{
                name = $_.BaseName
                appId = ""
                launchTarget = $_.FullName
                source = "shortcut"
              }
            }
          } catch {}
        }

        $apps | ConvertTo-Json -Depth 3 -Compress
      `, {}, 15_000);

      if (stdout) {
        const rawList = JSON.parse(stdout) as Array<{
          name?: string;
          appId?: string;
          launchTarget?: string;
          source?: string;
        }>;
        const arr = Array.isArray(rawList) ? rawList : [rawList];
        for (const item of arr) {
          if (!item?.name) continue;
          addApp({
            name: String(item.name),
            appId: item.appId ? String(item.appId) : undefined,
            launchTarget: String(item.launchTarget || item.name),
            source:
              item.source === 'registry'
                ? 'registry'
                : item.source === 'shortcut'
                  ? 'shortcut'
                  : 'start_apps',
          });
        }
      }
    } catch {
      // Fallback to built-ins if registry scan partially restricted
    }
  } else {
    const desktopDirs = ['/usr/share/applications', path.join(os.homedir(), '.local/share/applications')];
    for (const dir of desktopDirs) {
      try {
        if (!fs.existsSync(dir)) continue;
        for (const file of fs.readdirSync(dir)) {
          if (!file.endsWith('.desktop')) continue;
          const content = fs.readFileSync(path.join(dir, file), 'utf8');
          const nameMatch = /^Name=(.+)$/m.exec(content);
          const execMatch = /^Exec=(.+)$/m.exec(content);
          if (nameMatch?.[1] && execMatch?.[1]) {
            addApp({
              name: nameMatch[1].trim(),
              launchTarget: execMatch[1].replace(/%[fFuUdDnNickvm]/g, '').trim(),
              source: 'desktop_entry',
            });
          }
        }
      } catch {
        // Ignore inaccessible dirs
      }
    }
  }

  let list = Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  if (needle) {
    list = list.filter(
      (a) =>
        a.name.toLowerCase().includes(needle) ||
        a.launchTarget.toLowerCase().includes(needle) ||
        (a.appId && a.appId.toLowerCase().includes(needle)),
    );
  }
  return list.slice(0, 150);
}

export async function listRunningWindows(): Promise<PcRunningWindow[]> {
  assertPermission('allowAppLaunchAndClose', 'App Launch & Close');

  if (IS_WINDOWS) {
    const { stdout } = await execPowerShellEncoded(`
      $procs = Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.Trim().Length -gt 0 } |
        Select-Object Id, ProcessName, MainWindowTitle, Responding, @{Name='MemoryMb';Expression={[math]::Round($_.WorkingSet64 / 1MB, 1)}}, @{Name='ExePath';Expression={ try { $_.Path } catch { '' } }}
      if (-not $procs) { "[]" } else { @($procs) | ConvertTo-Json -Depth 3 -Compress }
    `, {}, 10_000);
    if (!stdout || stdout === '[]') return [];
    const parsed = JSON.parse(stdout) as Array<{
      Id?: number;
      ProcessName?: string;
      MainWindowTitle?: string;
      Responding?: boolean;
      MemoryMb?: number;
      ExePath?: string;
    }>;
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr
      .filter((p) => p && typeof p.Id === 'number')
      .map((p) => ({
        pid: Number(p.Id),
        processName: String(p.ProcessName || 'process'),
        windowTitle: String(p.MainWindowTitle || ''),
        memoryMb: Number(p.MemoryMb || 0),
        responding: p.Responding !== false,
        executablePath: p.ExePath ? String(p.ExePath) : undefined,
      }));
  }

  // Non-Windows inspection
  const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,rss=,comm='], { timeout: 5000 });
  return String(stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 40)
    .map((line) => {
      const parts = line.split(/\s+/);
      const pid = Number(parts[0] || 0);
      const rssKb = Number(parts[1] || 0);
      const comm = parts.slice(2).join(' ') || 'process';
      return {
        pid,
        processName: comm,
        windowTitle: comm,
        memoryMb: Number((rssKb / 1024).toFixed(1)),
      };
    })
    .filter((x) => x.pid > 0);
}

function resolveUserAllowedPaths(): string[] {
  const db = getStore();
  const home = path.resolve(os.homedir());
  return [home, ...db.pcControl.allowedBasePaths.map((p) => path.resolve(p))];
}

function isSensitiveOrSystemPath(resolvedPath: string): boolean {
  const lower = resolvedPath.toLowerCase();
  const blockedSubstrings = [
    `${path.sep}windows${path.sep}system32`,
    `${path.sep}windows${path.sep}syswow64`,
    `${path.sep}secrets.json`,
    `${path.sep}session.key`,
    `${path.sep}zara-store.json`,
    `${path.sep}.env`,
  ];
  if (blockedSubstrings.some((b) => lower.includes(b))) return true;
  const baseName = path.basename(lower);
  if (baseName === '.env' || baseName.startsWith('.env.') || baseName === 'secrets.json') {
    return true;
  }
  return false;
}

export function resolveConfinedPath(rawInput: string): string {
  let clean = String(rawInput || '').trim();
  const home = os.homedir();
  if (!clean || clean === '~') {
    clean = home;
  } else if (clean.startsWith('~/') || clean.startsWith('~\\')) {
    clean = path.join(home, clean.slice(2));
  } else if (/^desktop$/i.test(clean)) {
    clean = path.join(home, 'Desktop');
  } else if (/^documents$/i.test(clean)) {
    clean = path.join(home, 'Documents');
  } else if (/^downloads$/i.test(clean)) {
    clean = path.join(home, 'Downloads');
  }

  const resolved = path.resolve(clean);
  if (isSensitiveOrSystemPath(resolved)) {
    throw new Error('Access to system or sensitive credential files is blocked for safety.');
  }
  const allowedRoots = resolveUserAllowedPaths();
  const insideAllowed = allowedRoots.some(
    (root) => resolved === root || resolved.startsWith(root.endsWith(path.sep) ? root : root + path.sep),
  );
  if (!insideAllowed) {
    throw new Error(
      `Path "${resolved}" is outside your allowed user directories (${home}).`,
    );
  }
  return resolved;
}

export async function openSoftware(
  appQuery: string,
  argsOrFile?: string,
  requestedBy = 'ZARA Assistant',
): Promise<{ ok: boolean; launched: string; method: string; note?: string }> {
  assertPermission('allowAppLaunchAndClose', 'App Launch & Close');
  const raw = String(appQuery || '').trim();
  if (!raw) throw new Error('Software name or URL is required.');

  // URL opening (http/https only)
  if (/^https?:\/\//i.test(raw)) {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Only http:// and https:// URLs are allowed.');
    }
    if (IS_WINDOWS) {
      await execPowerShellEncoded(`Start-Process -FilePath $payload.url`, { url: parsed.toString() });
    } else {
      await execFileAsync(process.platform === 'darwin' ? 'open' : 'xdg-open', [parsed.toString()]);
    }
    recordPcAction({
      action: 'open_url',
      target: parsed.toString(),
      status: 'completed',
      summary: `Opened URL: ${parsed.toString()}`,
      requestedBy,
    });
    return { ok: true, launched: parsed.toString(), method: 'default_browser' };
  }

  if (!IS_WINDOWS) {
    const installed = await listInstalledApps(raw);
    const match = installed[0];
    if (!match) {
      throw new Error(
        `Running on ${process.platform}: "${raw}" could not be launched in this cloud/Linux environment. Install the ZARA Windows .exe on your Windows PC for full Windows software launch.`,
      );
    }
    const parts = match.launchTarget.split(/\s+/).filter(Boolean);
    await execFileAsync(parts[0], parts.slice(1));
    recordPcAction({
      action: 'open_app',
      target: match.name,
      status: 'completed',
      summary: `Opened ${match.name}`,
      requestedBy,
    });
    return { ok: true, launched: match.name, method: 'desktop_entry' };
  }

  // Windows intelligent app resolution
  const lower = raw.toLowerCase();
  const aliasCandidates = APP_ALIAS_MAP[lower] || [raw];
  const installed = await listInstalledApps();

  let matchedApp: PcInstalledApp | undefined;
  for (const cand of aliasCandidates) {
    const c = cand.toLowerCase();
    matchedApp =
      installed.find((a) => a.name.toLowerCase() === c) ||
      installed.find((a) => a.launchTarget.toLowerCase() === c) ||
      installed.find((a) => a.name.toLowerCase().startsWith(c)) ||
      installed.find((a) => a.name.toLowerCase().includes(c));
    if (matchedApp) break;
  }

  const safeArgFile = argsOrFile?.trim() ? resolveConfinedPath(argsOrFile.trim()) : '';

  if (matchedApp?.appId && !safeArgFile) {
    await execPowerShellEncoded(
      `Start-Process "explorer.exe" -ArgumentList ("shell:AppsFolder\\" + $payload.appId)`,
      { appId: matchedApp.appId },
    );
    recordPcAction({
      action: 'open_app',
      target: matchedApp.name,
      status: 'completed',
      summary: `Opened ${matchedApp.name} via StartApps`,
      requestedBy,
    });
    return { ok: true, launched: matchedApp.name, method: 'start_apps' };
  }

  const launchTarget =
    matchedApp?.launchTarget ||
    aliasCandidates.find((c) => c.endsWith('.exe')) ||
    raw;

  const { stdout } = await execPowerShellEncoded(
    `
      $target = [string]$payload.target
      $argFile = [string]$payload.argFile
      if ($target -like "shell:AppsFolder\\*") {
        Start-Process "explorer.exe" -ArgumentList $target
        @{ ok = $true; method = "apps_folder" } | ConvertTo-Json -Compress
        exit 0
      }
      if ($argFile) {
        Start-Process -FilePath $target -ArgumentList $argFile
      } else {
        Start-Process -FilePath $target
      }
      @{ ok = $true; method = "start_process" } | ConvertTo-Json -Compress
    `,
    { target: launchTarget, argFile: safeArgFile },
  );

  recordPcAction({
    action: 'open_app',
    target: matchedApp?.name || raw,
    status: 'completed',
    summary: `Opened ${matchedApp?.name || raw}${safeArgFile ? ` with ${path.basename(safeArgFile)}` : ''}`,
    requestedBy,
  });

  return {
    ok: true,
    launched: matchedApp?.name || raw,
    method: stdout ? 'windows_shell' : 'start_process',
  };
}

export async function focusWindow(
  target: string,
  requestedBy = 'ZARA Assistant',
): Promise<{ ok: boolean; windowTitle: string; pid: number }> {
  assertPermission('allowGuiAutomation', 'GUI & Screen Automation');
  if (!IS_WINDOWS) {
    throw new Error('Window focusing is supported on Windows PC hosts.');
  }
  const needle = String(target || '').trim();
  if (!needle) throw new Error('Window title or process name is required.');

  const { stdout } = await execPowerShellEncoded(
    `
      Add-Type @"
        using System;
        using System.Runtime.InteropServices;
        public class ZaraWin {
          [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
          [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
        }
"@
      $q = ([string]$payload.query).ToLower()
      $proc = Get-Process | Where-Object {
        $_.MainWindowHandle -ne 0 -and (
          $_.MainWindowTitle.ToLower().Contains($q) -or
          $_.ProcessName.ToLower().Contains($q)
        )
      } | Select-Object -First 1
      if (-not $proc) {
        throw "No open window matched '$($payload.query)'."
      }
      [void][ZaraWin]::ShowWindow($proc.MainWindowHandle, 9)
      [void][ZaraWin]::SetForegroundWindow($proc.MainWindowHandle)
      @{ pid = $proc.Id; title = $proc.MainWindowTitle; process = $proc.ProcessName } | ConvertTo-Json -Compress
    `,
    { query: needle },
  );

  const info = JSON.parse(stdout) as { pid: number; title: string };
  recordPcAction({
    action: 'focus_window',
    target: info.title,
    status: 'completed',
    summary: `Focused window "${info.title}"`,
    requestedBy,
  });
  return { ok: true, windowTitle: info.title, pid: info.pid };
}

export async function closeSoftware(
  target: string,
  force = false,
  requestedBy = 'ZARA Assistant',
): Promise<{ ok: boolean; closed: string[]; mode: 'graceful' | 'force' }> {
  assertPermission('allowAppLaunchAndClose', 'App Launch & Close');
  const query = String(target || '').trim().toLowerCase();
  if (!query) throw new Error('Software name, window title, or PID is required.');

  if (PROTECTED_PROCESS_NAMES.has(query.replace(/\.exe$/i, ''))) {
    throw new Error(`Closing critical system process "${target}" is blocked for safety.`);
  }

  if (!IS_WINDOWS) {
    throw new Error('Closing desktop software is supported when running on Windows PC.');
  }

  const { stdout } = await execPowerShellEncoded(
    `
      $q = [string]$payload.query
      $force = [bool]$payload.force
      $selfPid = [int]$payload.selfPid
      $parentPid = [int]$payload.parentPid
      $protected = @('csrss','wininit','lsass','smss','services','svchost','winlogon','dwm','system','idle','registry','explorer')

      $matches = @()
      if ($q -match '^\\d+$') {
        $pidVal = [int]$q
        $matches = Get-Process -Id $pidVal -ErrorAction SilentlyContinue
      } else {
        $matches = Get-Process | Where-Object {
          ($_.ProcessName -and $_.ProcessName.ToLower().Contains($q)) -or
          ($_.MainWindowTitle -and $_.MainWindowTitle.ToLower().Contains($q))
        }
      }

      $closed = @()
      foreach ($p in $matches) {
        if ($p.Id -eq $selfPid -or $p.Id -eq $parentPid) { continue }
        if ($protected -contains $p.ProcessName.ToLower()) { continue }
        if ($force) {
          Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        } else {
          if ($p.MainWindowHandle -ne 0) {
            [void]$p.CloseMainWindow()
          } else {
            Stop-Process -Id $p.Id -ErrorAction SilentlyContinue
          }
        }
        $closed += "$($p.ProcessName) (PID $($p.Id))"
      }
      @{ closed = $closed } | ConvertTo-Json -Depth 3 -Compress
    `,
    {
      query,
      force,
      selfPid: process.pid,
      parentPid: process.ppid || 0,
    },
  );

  const parsed = JSON.parse(stdout || '{"closed":[]}') as { closed?: string[] | string };
  const closedList = Array.isArray(parsed.closed)
    ? parsed.closed
    : parsed.closed
      ? [parsed.closed]
      : [];

  if (closedList.length === 0) {
    throw new Error(`No closeable running software matched "${target}".`);
  }

  recordPcAction({
    action: 'close_app',
    target,
    status: 'completed',
    summary: `Closed ${closedList.join(', ')} (${force ? 'force' : 'graceful'})`,
    requestedBy,
  });

  return { ok: true, closed: closedList, mode: force ? 'force' : 'graceful' };
}

export async function captureScreenPng(): Promise<{
  ok: boolean;
  width: number;
  height: number;
  mimeType: 'image/png';
  base64Png: string;
  dataUrl: string;
}> {
  assertPermission('allowGuiAutomation', 'GUI & Screen Automation');
  if (!IS_WINDOWS) {
    throw new Error('Live desktop screen capture is available when running on Windows PC.');
  }

  const { stdout } = await execPowerShellEncoded(
    `
      Add-Type -AssemblyName System.Windows.Forms
      Add-Type -AssemblyName System.Drawing
      Add-Type @"
        using System;
        using System.Runtime.InteropServices;
        public class ZaraScreenDpi {
          [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        }
"@
      [void][ZaraScreenDpi]::SetProcessDPIAware()
      $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      $bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
      $graphics = [System.Drawing.Graphics]::FromImage($bmp)
      $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
      $ms = New-Object System.IO.MemoryStream
      $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      $b64 = [Convert]::ToBase64String($ms.ToArray())
      $ms.Dispose()
      $graphics.Dispose()
      $bmp.Dispose()
      @{ width = $bounds.Width; height = $bounds.Height; base64 = $b64 } | ConvertTo-Json -Compress
    `,
    {},
    15_000,
  );

  const parsed = JSON.parse(stdout) as { width: number; height: number; base64: string };
  return {
    ok: true,
    width: parsed.width,
    height: parsed.height,
    mimeType: 'image/png',
    base64Png: parsed.base64,
    dataUrl: `data:image/png;base64,${parsed.base64}`,
  };
}

export async function performGuiSteps(
  steps: PcAutomationStep[],
  requestedBy = 'ZARA Assistant',
): Promise<{ ok: boolean; stepsExecuted: number; details: string[] }> {
  assertPermission('allowGuiAutomation', 'GUI & Screen Automation');
  if (!IS_WINDOWS) {
    throw new Error('Mouse & keyboard GUI automation is available when running on Windows PC.');
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error('At least one GUI automation step is required.');
  }

  const bounded = steps.slice(0, 25).map((step) => {
    if (step.type === 'wait') {
      return { ...step, ms: Math.min(Math.max(Number(step.ms || 250), 50), 10_000) };
    }
    return step;
  });

  const { stdout } = await execPowerShellEncoded(
    `
      Add-Type -AssemblyName System.Windows.Forms
      Add-Type @"
        using System;
        using System.Runtime.InteropServices;
        public class ZaraInput {
          [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
          [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
          [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
          [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
          [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
          [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
        }
"@
      [void][ZaraInput]::SetProcessDPIAware()

      function Get-Vk([string]$token) {
        switch ($token.ToLower()) {
          'ctrl' { return 0x11 }
          'control' { return 0x11 }
          'alt' { return 0x12 }
          'shift' { return 0x10 }
          'win' { return 0x5B }
          'enter' { return 0x0D }
          'return' { return 0x0D }
          'tab' { return 0x09 }
          'esc' { return 0x1B }
          'escape' { return 0x1B }
          'space' { return 0x20 }
          'backspace' { return 0x08 }
          'delete' { return 0x2E }
          'del' { return 0x2E }
          'home' { return 0x24 }
          'end' { return 0x23 }
          'pageup' { return 0x21 }
          'pagedown' { return 0x22 }
          'left' { return 0x25 }
          'up' { return 0x26 }
          'right' { return 0x27 }
          'down' { return 0x28 }
          'f1' { return 0x70 }
          'f2' { return 0x71 }
          'f3' { return 0x72 }
          'f4' { return 0x73 }
          'f5' { return 0x74 }
          'f6' { return 0x75 }
          'f7' { return 0x76 }
          'f8' { return 0x77 }
          'f9' { return 0x78 }
          'f10' { return 0x79 }
          'f11' { return 0x7A }
          'f12' { return 0x7B }
          default {
            if ($token.Length -eq 1) {
              $ch = [char]$token.ToUpper()[0]
              return [byte]$ch
            }
            return 0
          }
        }
      }

      function Send-Combo([string]$combo) {
        $parts = $combo -split '\\+' | ForEach-Object { $_.Trim() } | Where-Object { $_ }
        $vks = @()
        foreach ($p in $parts) {
          $vk = Get-Vk $p
          if ($vk -gt 0) { $vks += [byte]$vk }
        }
        foreach ($vk in $vks) {
          [ZaraInput]::keybd_event($vk, 0, 0, [UIntPtr]::Zero)
          Start-Sleep -Milliseconds 25
        }
        for ($i = $vks.Count - 1; $i -ge 0; $i--) {
          [ZaraInput]::keybd_event($vks[$i], 0, 2, [UIntPtr]::Zero)
          Start-Sleep -Milliseconds 25
        }
      }

      $log = @()
      foreach ($step in $payload.steps) {
        switch ($step.type) {
          'focus_window' {
            $q = ([string]$step.target).ToLower()
            $proc = Get-Process | Where-Object {
              $_.MainWindowHandle -ne 0 -and (
                $_.MainWindowTitle.ToLower().Contains($q) -or
                $_.ProcessName.ToLower().Contains($q)
              )
            } | Select-Object -First 1
            if ($proc) {
              [void][ZaraInput]::ShowWindow($proc.MainWindowHandle, 9)
              [void][ZaraInput]::SetForegroundWindow($proc.MainWindowHandle)
              Start-Sleep -Milliseconds 250
              $log += "Focused $($proc.MainWindowTitle)"
            } else {
              $log += "Window not found: $($step.target)"
            }
          }
          'wait' {
            Start-Sleep -Milliseconds ([int]$step.ms)
            $log += "Waited $($step.ms)ms"
          }
          'mouse_move' {
            [void][ZaraInput]::SetCursorPos([int]$step.x, [int]$step.y)
            $log += "Moved mouse to ($($step.x), $($step.y))"
          }
          'mouse_click' {
            if ($null -ne $step.x -and $null -ne $step.y) {
              [void][ZaraInput]::SetCursorPos([int]$step.x, [int]$step.y)
              Start-Sleep -Milliseconds 60
            }
            $btn = if ($step.button) { [string]$step.button } else { 'left' }
            if ($btn -eq 'right') {
              [ZaraInput]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero)
              [ZaraInput]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)
            } elseif ($btn -eq 'double') {
              [ZaraInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
              [ZaraInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
              Start-Sleep -Milliseconds 70
              [ZaraInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
              [ZaraInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
            } else {
              [ZaraInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
              [ZaraInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
            }
            $log += "Clicked ($btn)"
          }
          'mouse_drag' {
            [void][ZaraInput]::SetCursorPos([int]$step.x, [int]$step.y)
            Start-Sleep -Milliseconds 50
            [ZaraInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 80
            [void][ZaraInput]::SetCursorPos([int]$step.toX, [int]$step.toY)
            Start-Sleep -Milliseconds 80
            [ZaraInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
            $log += "Dragged ($($step.x),$($step.y)) -> ($($step.toX),$($step.toY))"
          }
          'mouse_scroll' {
            if ($null -ne $step.x -and $null -ne $step.y) {
              [void][ZaraInput]::SetCursorPos([int]$step.x, [int]$step.y)
              Start-Sleep -Milliseconds 50
            }
            [ZaraInput]::mouse_event(0x0800, 0, 0, [int]$step.deltaY, [UIntPtr]::Zero)
            $log += "Scrolled ($($step.deltaY))"
          }
          'type_text' {
            $txt = [string]$step.text
            if ($txt.Length -gt 0) {
              try {
                Set-Clipboard -Value $txt
              } catch {
                [System.Windows.Forms.Clipboard]::SetText($txt)
              }
              Start-Sleep -Milliseconds 80
              Send-Combo 'ctrl+v'
              Start-Sleep -Milliseconds 90
            }
            if ($step.pressEnter) {
              Send-Combo 'enter'
            }
            $log += "Typed $($txt.Length) chars"
          }
          'press_hotkey' {
            Send-Combo ([string]$step.keys)
            $log += "Pressed hotkey $($step.keys)"
          }
        }
        Start-Sleep -Milliseconds 120
      }

      @{ details = $log } | ConvertTo-Json -Depth 3 -Compress
    `,
    { steps: bounded },
    30_000,
  );

  const parsed = JSON.parse(stdout || '{"details":[]}') as { details?: string[] | string };
  const details = Array.isArray(parsed.details)
    ? parsed.details
    : parsed.details
      ? [parsed.details]
      : [];

  recordPcAction({
    action: 'gui_automation',
    status: 'completed',
    summary: `Executed ${bounded.length} GUI step(s): ${details.slice(0, 3).join('; ')}`,
    requestedBy,
  });

  return { ok: true, stepsExecuted: bounded.length, details };
}

export async function automateSoftwareWithVision(opts: {
  goal: string;
  targetApp?: string;
  maxSteps?: number;
  requestedBy?: string;
}): Promise<{
  ok: boolean;
  summary: string;
  roundsCompleted: number;
  actionsTaken: string[];
  latestScreenshotDataUrl?: string;
}> {
  assertPermission('allowGuiAutomation', 'GUI & Screen Automation');
  if (!IS_WINDOWS) {
    throw new Error('Visual A-Z software automation requires Windows desktop runtime.');
  }
  if (!isGeminiConfigured()) {
    throw new Error('Gemini API key is required for visual screen understanding inside software.');
  }

  const actionsTaken: string[] = [];
  if (opts.targetApp?.trim()) {
    try {
      await focusWindow(opts.targetApp.trim(), opts.requestedBy);
      actionsTaken.push(`Focused ${opts.targetApp.trim()}`);
    } catch {
      assertPermission('allowAppLaunchAndClose', 'App Launch & Close');
      await openSoftware(opts.targetApp.trim(), undefined, opts.requestedBy);
      actionsTaken.push(`Launched ${opts.targetApp.trim()}`);
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  const maxRounds = Math.min(Math.max(Number(opts.maxSteps || 5), 1), 8);
  let latestScreenshotDataUrl: string | undefined;
  let finalSummary = '';

  for (let round = 1; round <= maxRounds; round++) {
    const snap = await captureScreenPng();
    latestScreenshotDataUrl = snap.dataUrl;
    const windows = await listRunningWindows().catch(() => []);
    const winSummary = windows
      .slice(0, 12)
      .map((w) => `${w.processName}: "${w.windowTitle}"`)
      .join('\n');

    const prompt = [
      `You are ZARA PC Operator controlling a Windows ${snap.width}x${snap.height} screen.`,
      `User Goal: ${opts.goal}`,
      `Round ${round} of ${maxRounds}.`,
      `Open Windows:\n${winSummary || 'None detected'}`,
      `Actions taken so far:\n${actionsTaken.join('\n') || 'None yet'}`,
      `Inspect the attached screenshot carefully. Decide the next 1 to 4 concrete GUI steps to progress or complete the goal.`,
      `Return ONLY valid JSON with this exact shape:`,
      `{"status":"continue"|"done"|"blocked","summary":"short progress note","steps":[{"type":"focus_window"|"wait"|"mouse_click"|"mouse_move"|"mouse_scroll"|"type_text"|"press_hotkey","target":"...","x":0,"y":0,"button":"left"|"right"|"double","text":"...","pressEnter":false,"keys":"ctrl+s","deltaY":-300,"ms":400}]}`,
      `Rules:`,
      `- Pixel coordinates (x, y) MUST be within 0..${snap.width} and 0..${snap.height}.`,
      `- Prefer keyboard shortcuts or Clipboard paste ("type_text") when reliable.`,
      `- If the goal is already visibly completed on screen, return status: "done" and empty steps: [].`,
    ].join('\n');

    const rawJson = await withGeminiKeyFailover(async (ai) => {
      const resp = await ai.models.generateContent({
        model: GEMINI_CHAT_MODEL,
        contents: {
          parts: [
            { inlineData: { mimeType: 'image/png', data: snap.base64Png } },
            { text: prompt },
          ],
        },
        config: {
          responseMimeType: 'application/json',
        },
      });
      return resp.text || '{}';
    });

    let plan: {
      status?: 'continue' | 'done' | 'blocked';
      summary?: string;
      steps?: PcAutomationStep[];
    };
    try {
      plan = JSON.parse(rawJson) as typeof plan;
    } catch {
      finalSummary = 'Could not parse AI visual plan.';
      break;
    }

    if (plan.summary) finalSummary = plan.summary;

    if (plan.status === 'done') {
      return {
        ok: true,
        summary: finalSummary || 'Software task completed.',
        roundsCompleted: round,
        actionsTaken,
        latestScreenshotDataUrl,
      };
    }

    if (plan.status === 'blocked' || !Array.isArray(plan.steps) || plan.steps.length === 0) {
      return {
        ok: false,
        summary: finalSummary || 'Could not determine safe next action on screen.',
        roundsCompleted: round,
        actionsTaken,
        latestScreenshotDataUrl,
      };
    }

    const stepOut = await performGuiSteps(plan.steps, opts.requestedBy);
    actionsTaken.push(...stepOut.details);
    await new Promise((r) => setTimeout(r, 700));
  }

  return {
    ok: true,
    summary: finalSummary || 'Completed maximum visual automation steps.',
    roundsCompleted: maxRounds,
    actionsTaken,
    latestScreenshotDataUrl,
  };
}

export function listLocalDirectory(rawDirPath = '~'): {
  path: string;
  entries: Array<{ name: string; kind: 'dir' | 'file'; sizeBytes: number }>;
} {
  assertPermission('allowFileSystem', 'File System');
  const resolved = resolveConfinedPath(rawDirPath);
  const dirents = fs.readdirSync(resolved, { withFileTypes: true }).slice(0, 120);
  const entries = dirents.map((d) => {
    const full = path.join(resolved, d.name);
    let sizeBytes = 0;
    try {
      if (d.isFile()) sizeBytes = fs.statSync(full).size;
    } catch {
      // Ignore stat error
    }
    return {
      name: d.name,
      kind: (d.isDirectory() ? 'dir' : 'file') as 'dir' | 'file',
      sizeBytes,
    };
  });
  return { path: resolved, entries };
}

export function readLocalTextFile(rawFilePath: string): { path: string; content: string; truncated: boolean } {
  assertPermission('allowFileSystem', 'File System');
  const resolved = resolveConfinedPath(rawFilePath);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) throw new Error('Target path is not a file.');
  const maxBytes = 64 * 1024;
  const raw = fs.readFileSync(resolved, 'utf8');
  const truncated = raw.length > maxBytes;
  return {
    path: resolved,
    content: truncated ? raw.slice(0, maxBytes) : raw,
    truncated,
  };
}

export function writeLocalTextFile(
  rawFilePath: string,
  content: string,
  requestedBy = 'ZARA Assistant',
): { ok: boolean; path: string; bytesWritten: number } {
  assertPermission('allowFileSystem', 'File System');
  const resolved = resolveConfinedPath(rawFilePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, 'utf8');
  const bytesWritten = Buffer.byteLength(content, 'utf8');
  recordPcAction({
    action: 'write_file',
    target: resolved,
    status: 'completed',
    summary: `Wrote ${bytesWritten} bytes to ${path.basename(resolved)}`,
    requestedBy,
  });
  return { ok: true, path: resolved, bytesWritten };
}

export async function runAuthorizedCommand(
  command: string,
  requestedBy = 'ZARA Assistant',
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  assertPermission('allowTerminalCommands', 'Terminal Commands');
  const clean = String(command || '').trim();
  if (!clean) throw new Error('Command text is required.');

  if (IS_WINDOWS) {
    const { stdout, stderr } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', clean],
      { timeout: 25_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
    );
    recordPcAction({
      action: 'run_command',
      target: clean.slice(0, 80),
      status: 'completed',
      summary: `Ran PowerShell command: ${clean.slice(0, 60)}`,
      requestedBy,
    });
    return {
      ok: true,
      stdout: String(stdout || '').slice(0, 8000),
      stderr: String(stderr || '').slice(0, 4000),
    };
  }

  const { stdout, stderr } = await execFileAsync('/bin/sh', ['-c', clean], {
    timeout: 25_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  recordPcAction({
    action: 'run_command',
    target: clean.slice(0, 80),
    status: 'completed',
    summary: `Ran shell command: ${clean.slice(0, 60)}`,
    requestedBy,
  });
  return {
    ok: true,
    stdout: String(stdout || '').slice(0, 8000),
    stderr: String(stderr || '').slice(0, 4000),
  };
}
