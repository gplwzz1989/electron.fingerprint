param(
  [string]$RuntimeRoot = $env:FP_ELECTRON_RUNTIME,
  [string]$Compiler = $env:FP_NSIS_COMPILER,
  [string]$ResourceEditor = $env:FP_RESOURCE_EDITOR,
  [string]$OutputRoot,
  [string]$AppUrl,
  [ValidateSet('dev', 'test', 'prod')][string]$Environment = 'prod',
  [string]$BuildConfig,
  [string]$PlatformRuntimeRoot = $env:FP_PLATFORM_RUNTIME_DIR,
  [string]$MediaPlatformRuntimeRoot = $env:FP_MEDIA_PLATFORM_RUNTIME_DIR
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$distRoot = [IO.Path]::GetFullPath((Join-Path $projectRoot 'dist'))
$outputRoot = if ($OutputRoot) {
  [IO.Path]::GetFullPath($OutputRoot)
} else {
  Join-Path $distRoot $Environment
}

if (!$outputRoot.StartsWith($distRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -and !$outputRoot.Equals($distRoot, [StringComparison]::OrdinalIgnoreCase)) {
  throw '打包产物必须使用 fingerprint-browser/dist 固定目录或其环境子目录（dev、test、prod）。'
}

$payload = Join-Path $outputRoot 'fingerprint-browser-win-x64'
$buildRoot = Join-Path $outputRoot 'installer-build'
$failureMessage = '打包失败，请检查运行时、安装包编译工具和输出目录。'

function Remove-Output ([string]$Target) {
  $resolved = [IO.Path]::GetFullPath($Target)
  if (!$resolved.StartsWith($outputRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -and !$resolved.Equals($outputRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw '清理路径超出产物目录。'
  }
  if (!(Test-Path -LiteralPath $resolved)) { return }
  $item = Get-Item -LiteralPath $resolved -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '产物目录不能是目录链接。' }
  if ($item.PSIsContainer) {
    $userFiles = Get-ChildItem -LiteralPath $resolved -Recurse -Force -File | Where-Object { $_.Name -in @('profiles.json', 'environments.json') }
    if ($userFiles) { throw '历史产物包含用户数据，不能自动清理。' }
  }
  Add-Type -AssemblyName Microsoft.VisualBasic
  if ($item.PSIsContainer) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($resolved, 'OnlyErrorDialogs', 'SendToRecycleBin') }
  else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($resolved, 'OnlyErrorDialogs', 'SendToRecycleBin') }
}

try {
  if (!$BuildConfig) { $BuildConfig = Join-Path $projectRoot 'build-config.json' }
  $environmentConfig = Get-Content -LiteralPath $BuildConfig -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($environmentConfig.$Environment.updatePublicKey -match 'PRIVATE KEY') { throw '更新打包配置只能填写公钥，不能包含签名私钥。' }
  if (!$AppUrl) { $AppUrl = $environmentConfig.$Environment.appUrl }
  if (!$AppUrl) { $failureMessage = "请在打包配置文件中填写 $Environment 环境的工作空间 URL。"; throw $failureMessage }
  $validatedUrl = & node -e "process.stdout.write(require(process.argv[1]).validateAppUrl(process.argv[2]))" (Join-Path $projectRoot 'client-config.js') $AppUrl
  if ($LASTEXITCODE -ne 0) { throw '工作空间 URL 校验失败。' }

  if (!$RuntimeRoot) {
    $runtimeCandidates = @(
      'F:\mywork\electron-fp-build\src\out\Release',
      'J:\awork\electron-fp-build\src\out\Release',
      (Join-Path $projectRoot 'runtime')
    )
    foreach ($cand in $runtimeCandidates) {
      if (Test-Path -LiteralPath (Join-Path $cand 'electron.exe')) {
        $RuntimeRoot = $cand
        break
      }
    }
  }
  if (!$RuntimeRoot) { throw '请通过 RuntimeRoot 参数或 FP_ELECTRON_RUNTIME 指定已有运行时目录，基座不会编译内核。' }
  $RuntimeRoot = (Resolve-Path -LiteralPath $RuntimeRoot).Path

  if (!$PlatformRuntimeRoot) {
    $platformCandidates = @(
      (Join-Path $projectRoot '..\media-platform\dist'),
      'F:\mywork\media-platform\dist',
      (Join-Path $projectRoot 'platform-runtime')
    )
    foreach ($cand in $platformCandidates) {
      if (Test-Path -LiteralPath (Join-Path $cand 'manifest.json')) {
        $PlatformRuntimeRoot = $cand
        break
      }
    }
  }
  if (!$PlatformRuntimeRoot) { throw '请通过 PlatformRuntimeRoot 指定已发布的平台能力目录。' }
  $PlatformRuntimeRoot = (Resolve-Path -LiteralPath $PlatformRuntimeRoot).Path
  if ($PlatformRuntimeRoot.StartsWith($distRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw '平台能力输入不能位于待清理目录。' }

  & node -e "new (require(process.argv[1]).PlatformRuntime)(process.argv[2]).load().catch(()=>{console.error('平台能力包校验失败。');process.exitCode=1})" (Join-Path $projectRoot 'platform-runtime.js') $PlatformRuntimeRoot
  if ($LASTEXITCODE -ne 0) { throw '平台能力包不可用，已保留旧产物。' }
  $platformManifest = Get-Content -LiteralPath (Join-Path $PlatformRuntimeRoot 'manifest.json') -Raw -Encoding utf8 | ConvertFrom-Json

  if (!$MediaPlatformRuntimeRoot) {
    $mediaPlatformCandidates = @(
      (Join-Path $projectRoot 'media-platform-node'),
      'F:\mywork\media-platform\dist\node',
      (Join-Path $projectRoot '..\media-platform\dist\node')
    )
    foreach ($cand in $mediaPlatformCandidates) {
      if (Test-Path -LiteralPath (Join-Path $cand 'node-manifest.json')) {
        $MediaPlatformRuntimeRoot = $cand
        break
      }
    }
  }
  if (!$MediaPlatformRuntimeRoot) { throw '请通过 MediaPlatformRuntimeRoot 指定已发布的 Node 发布功能包目录。' }
  $MediaPlatformRuntimeRoot = (Resolve-Path -LiteralPath $MediaPlatformRuntimeRoot).Path
  if ($MediaPlatformRuntimeRoot.StartsWith($distRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Node 发布功能包输入不能位于待清理目录。' }
  $mediaManifest = Get-Content -LiteralPath (Join-Path $MediaPlatformRuntimeRoot 'node-manifest.json') -Raw -Encoding utf8 | ConvertFrom-Json
  if ($mediaManifest.format -ne 'media-platform-node-release/1' -or $mediaManifest.apiVersion -ne 'media-platform-api/1' -or $mediaManifest.entry.file -notmatch '^[a-zA-Z0-9][a-zA-Z0-9._-]*\.cjs$' -or $mediaManifest.entry.bytes -gt 16777216) { throw 'Node 发布功能包清单无效。' }
  $mediaEntry = Join-Path $MediaPlatformRuntimeRoot $mediaManifest.entry.file
  if ((Get-Item -LiteralPath $mediaEntry).Length -ne $mediaManifest.entry.bytes -or (Get-FileHash -LiteralPath $mediaEntry -Algorithm SHA256).Hash.ToLowerInvariant() -ne $mediaManifest.entry.sha256) { throw 'Node 发布功能包校验失败，已保留旧产物。' }
  & node --experimental-strip-types (Join-Path $PSScriptRoot 'build-media-publish.ts')
  if ($LASTEXITCODE -ne 0) { throw '发布桥接 TypeScript 编译失败，已保留旧产物。' }

  if (!$Compiler) { $Compiler = Join-Path $env:LOCALAPPDATA 'electron-builder/Cache/nsis/nsis-3.0.4.1/makensis.exe' }
  if (!(Test-Path -LiteralPath $Compiler)) { throw '未找到安装包编译工具。' }
  if (!$ResourceEditor) { $ResourceEditor = Join-Path $env:LOCALAPPDATA 'electron-builder/Cache/winCodeSign/winCodeSign-2.6.0/rcedit-x64.exe' }
  if (!(Test-Path -LiteralPath $ResourceEditor)) { throw '未找到应用图标与产品信息编辑工具。' }
  foreach ($inputPath in @($RuntimeRoot, $BuildConfig, $Compiler, $ResourceEditor)) {
    if ([IO.Path]::GetFullPath($inputPath).StartsWith($distRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw '打包输入或工具位于待清理目录，请先使用目录外的已有资源。' }
  }

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $reference = [IO.Compression.ZipFile]::OpenRead((Join-Path $RuntimeRoot 'dist.zip'))
  try { $runtimeFiles = @($reference.Entries | Where-Object { $_.Name } | ForEach-Object { $_.FullName.TrimStart('./') }) } finally { $reference.Dispose() }
  foreach ($name in $runtimeFiles) {
    $source = [IO.Path]::GetFullPath((Join-Path $RuntimeRoot $name))
    if (!$source.StartsWith($RuntimeRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or !(Test-Path -LiteralPath $source -PathType Leaf)) {
      throw '完整运行时清单无效或文件缺失。'
    }
  }

  $metadata = Get-Content -LiteralPath (Join-Path $projectRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $productName = if ($environmentConfig.$Environment.appName) {
    $environmentConfig.$Environment.appName
  } else {
    if ($Environment -eq 'prod') { '指纹浏览器' }
    elseif ($Environment -eq 'dev') { '指纹浏览器 (开发版)' }
    else { '指纹浏览器 (测试版)' }
  }
  $metadata.productName = $productName
  $applicationId = if ($environmentConfig.$Environment.applicationId) {
    $environmentConfig.$Environment.applicationId
  } else {
    if ($Environment -eq 'prod') { 'com.qijie.fingerprintbrowser' } else { "com.qijie.fingerprintbrowser.$Environment" }
  }
  $exeName = if ($Environment -eq 'prod') { '指纹浏览器.exe' } else { "$productName.exe" }
  $installerName = "$productName-安装包.exe"
  $portableName = "$productName-便携版.zip"
  $installer = Join-Path $outputRoot $installerName
  $compiledInstaller = Join-Path $buildRoot $installerName
  $portable = Join-Path $outputRoot $portableName

  $failureMessage = "清理旧产物失败，请关闭正在运行的 $productName 客户端，并确认旧目录没有用户数据。"
  if (Test-Path -LiteralPath $outputRoot) {
    $pending = [Collections.Generic.Queue[string]]::new()
    $pending.Enqueue($outputRoot)
    while ($pending.Count) {
      $directory = $pending.Dequeue()
      if ((Get-Item -LiteralPath $directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '产物目录包含链接，已停止清理。' }
      foreach ($item in (Get-ChildItem -LiteralPath $directory -Force)) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '产物目录包含链接，已停止清理。' }
        if ($item.Name -in @('data','workspace','profiles.json','environments.json','encryption.key','.env','.env.dev','.env.prod')) { throw '历史产物包含用户数据或真实配置，已停止清理。' }
        if ($item.PSIsContainer) { $pending.Enqueue($item.FullName) }
      }
    }
    $running = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($outputRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) }
    if ($running) { throw "旧产物正在运行，请先关闭客户端再打包：$($running.ProcessId)" }
    $oldOutputs = Get-ChildItem -LiteralPath $outputRoot -Force
    foreach ($item in $oldOutputs) { Remove-Output $item.FullName }
  }
  New-Item -ItemType Directory -Path $payload, $buildRoot -Force | Out-Null

  $failureMessage = '复制运行时和应用文件失败，请检查输出目录是否可写。'
  foreach ($name in $runtimeFiles) {
    $targetName = if ($name -eq 'electron.exe') { $exeName } else { $name }
    $destination = Join-Path $payload $targetName
    New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($destination)) -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $RuntimeRoot $name) -Destination $destination -Force
  }
  $application = Join-Path $payload 'resources/app'
  $platformDestination = Join-Path $payload 'resources/platform-runtime'
  New-Item -ItemType Directory -Path $platformDestination -Force | Out-Null
  foreach ($file in @('manifest.json', $platformManifest.file, $platformManifest.rpa.file)) { Copy-Item -LiteralPath (Join-Path $PlatformRuntimeRoot $file) -Destination $platformDestination -Force }
  $mediaDestination = Join-Path $payload 'resources/media-platform-node'
  New-Item -ItemType Directory -Path $mediaDestination -Force | Out-Null
  foreach ($file in @('node-manifest.json', $mediaManifest.entry.file)) { Copy-Item -LiteralPath (Join-Path $MediaPlatformRuntimeRoot $file) -Destination $mediaDestination -Force }
  New-Item -ItemType Directory -Path $application -Force | Out-Null
  Get-ChildItem -LiteralPath $projectRoot -File -Filter '*.js' | Copy-Item -Destination $application -Force
  foreach ($file in @('browser-shell.html', 'browser-shell.css', 'new-tab.html', 'new-tab.css', 'extensions.html', 'extensions.css', 'update-installer.ps1')) {
    Copy-Item -LiteralPath (Join-Path $projectRoot $file) -Destination $application -Force
  }
  Copy-Item -LiteralPath (Join-Path $projectRoot 'package.json') -Destination $application -Force
  foreach ($directory in @('assets', 'platform-automation')) {
    Copy-Item -LiteralPath (Join-Path $projectRoot $directory) -Destination $application -Recurse -Force
  }
  $mediaHub = Join-Path $application 'media-hub'
  New-Item -ItemType Directory -Path $mediaHub -Force | Out-Null
  foreach ($file in @('ffmpeg-provider.js', 'lyric-video.js')) {
    Copy-Item -LiteralPath (Join-Path $projectRoot "media-hub/$file") -Destination $mediaHub -Force
  }
  New-Item -ItemType Directory -Path (Join-Path $application 'renderer') -Force | Out-Null
  foreach ($file in @('x-grok-panel.html','x-grok-panel.js','x-grok-panel-preload.js','automation-panel.css')) {
    Copy-Item -LiteralPath (Join-Path $projectRoot "renderer/$file") -Destination (Join-Path $application 'renderer') -Force
  }
  $clientSettings = @{
    mediaPlatformManifestUrl = $environmentConfig.$Environment.mediaPlatformManifestUrl
    platformManifestUrl = $environmentConfig.$Environment.platformManifestUrl
    environment = $Environment
    appUrl = [string]$validatedUrl
    appName = $productName
    applicationId = $applicationId
    updateUrl = $environmentConfig.$Environment.updateUrl
    updatePublicKey = $environmentConfig.$Environment.updatePublicKey
    updatesEnabled = $environmentConfig.$Environment.updatesEnabled -eq $true
  }
  $clientSettings | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $application 'client-config.json') -Encoding utf8NoBOM
  & node -e "require(process.argv[1]).getClientConfig({packaged:true,directory:process.argv[2]})" (Join-Path $application 'client-config.js') $application
  if ($LASTEXITCODE -ne 0) { throw '客户端更新配置校验失败。' }

  $version = $metadata.version
  $failureMessage = '写入应用图标与产品信息失败，请检查资源编辑工具和输出程序。'
  $program = Join-Path $payload $exeName
  & $ResourceEditor $program --set-icon (Join-Path $application 'assets/saas.ico') --set-version-string ProductName $metadata.productName --set-version-string FileDescription $metadata.productName --set-version-string CompanyName '栖界' --set-version-string OriginalFilename $exeName --set-version-string InternalName $metadata.productName --set-file-version $version --set-product-version $version
  if ($LASTEXITCODE -ne 0) { throw '应用品牌资源更新失败。' }
  $commit = '未记录'; $sourceDirty = $false
  if (Get-Command git -ErrorAction SilentlyContinue) { $revision = & git -C $projectRoot rev-parse HEAD 2>$null; if ($LASTEXITCODE -eq 0) { $commit = $revision; $sourceDirty = [bool](& git -C $projectRoot status --porcelain -- .) } }
  $dataDirTarget = if ($applicationId -eq 'com.qijie.fingerprintbrowser') { '%LOCALAPPDATA%\Programs\栖界\指纹浏览器' } else { '%APPDATA%\' + $applicationId }
  @{ product = $metadata.productName; version = $version; sourceCommit = $commit; sourceDirty = $sourceDirty; clientShellVersion = 2; environment = $Environment; appUrl = [string]$validatedUrl; runtimeSha256 = (Get-FileHash -LiteralPath (Join-Path $RuntimeRoot 'electron.exe')).Hash; executableSha256 = (Get-FileHash -LiteralPath $program).Hash; applicationId = $applicationId; installDirectory = ('%ProgramFiles%\' + $metadata.productName); dataDirectory = $dataDirTarget } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $payload 'release-manifest.json') -Encoding utf8NoBOM

  # 卸载只删除安装包内的文件和空目录，用户数据和额外文件不会被递归删除。
  $files = Get-ChildItem -LiteralPath $payload -Recurse -File
  $uninstallLines = @($files | ForEach-Object { 'Delete "$INSTDIR\' + [IO.Path]::GetRelativePath($payload, $_.FullName) + '"' })
  $uninstallLines += @(Get-ChildItem -LiteralPath $payload -Recurse -Directory | Sort-Object { $_.FullName.Length } -Descending | ForEach-Object { 'RMDir "$INSTDIR\' + [IO.Path]::GetRelativePath($payload, $_.FullName) + '"' })
  $uninstallList = Join-Path $buildRoot 'uninstall-files.nsh'
  $uninstallLines | Set-Content -LiteralPath $uninstallList -Encoding utf8NoBOM

  $failureMessage = "安装包编译失败，请查看 dist/$Environment/installer-build/安装包编译.log。"
  & $Compiler /INPUTCHARSET UTF8 /OUTPUTCHARSET UTF8 "/DPAYLOAD_DIR=$payload" "/DOUTPUT_FILE=$compiledInstaller" "/DAPP_VERSION=$version" "/DAPP_NAME=$($metadata.productName)" "/DEXE_NAME=$exeName" "/DAPP_KEY=Software\Microsoft\Windows\CurrentVersion\Uninstall\$applicationId" "/DUNINSTALL_FILES=$uninstallList" (Join-Path $PSScriptRoot 'installer.nsi') |
    Out-File -LiteralPath (Join-Path $buildRoot '安装包编译.log') -Encoding utf8
  if ($LASTEXITCODE -ne 0) { throw '安装包编译失败。' }

  $failureMessage = '新安装包已编译，覆盖旧安装包失败，请关闭正在运行的安装器后重新打包。'
  Copy-Item -LiteralPath $compiledInstaller -Destination $installer -Force

  $failureMessage = '生成便携包失败，请检查是否有程序正在占用旧包。'
  if (Test-Path -LiteralPath $portable) { Remove-Output $portable }
  [IO.Compression.ZipFile]::CreateFromDirectory($payload, $portable, [IO.Compression.CompressionLevel]::Optimal, $false)
  foreach ($artifact in @($installer, $portable)) {
    ((Get-FileHash -LiteralPath $artifact).Hash.ToLower() + '  ' + [IO.Path]::GetFileName($artifact)) | Set-Content -LiteralPath ($artifact + '.sha256') -Encoding utf8NoBOM
  }

  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PackageIconCache {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern void SHChangeNotify(uint eventId, uint flags, string item1, IntPtr item2);
}
'@
  foreach ($programFile in @($installer, $program)) { [PackageIconCache]::SHChangeNotify(0x2000, 0x1005, $programFile, [IntPtr]::Zero) }
  [PackageIconCache]::SHChangeNotify(0x08000000, 0x1000, $null, [IntPtr]::Zero)
  Copy-Item -LiteralPath (Join-Path $buildRoot '安装包编译.log') -Destination (Join-Path $outputRoot '安装包编译.log') -Force
  Remove-Output $buildRoot
  Write-Host "已生成 $Environment 环境安装包：$installer"
  Write-Host "已生成 $Environment 环境便携包：$portable"
  Write-Host "产物输出在 dist/$Environment，后续打包只覆盖本环境产物。"
} catch {
  Write-Host $failureMessage -ForegroundColor Red
  exit 1
}
