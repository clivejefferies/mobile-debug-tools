import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const httpInspectionAppId = 'tools.mobiledebug.httpinspectionfixture'

export type AndroidTrustVariant =
  | 'release_like'
  | 'debug_user_ca'
  | 'debug_raw_ca'

export interface BuildAndroidHttpFixtureOptions {
  platform: 'android'
  variant: AndroidTrustVariant
  originCaPem: string
  proxyCaPem?: string
}

export interface BuildIosHttpFixtureOptions {
  platform: 'ios'
}

export type BuildHttpFixtureOptions = BuildAndroidHttpFixtureOptions | BuildIosHttpFixtureOptions

function buildAndroidNetworkSecurityConfig(variant: AndroidTrustVariant, includeRawProxyCa: boolean): string {
  const baseBlock = [
    '  <base-config cleartextTrafficPermitted="false">',
    '    <trust-anchors>',
    '      <certificates src="system" />',
    '      <certificates src="@raw/origin_root_ca" />',
    '    </trust-anchors>',
    '  </base-config>'
  ].join('\n')

  if (variant === 'release_like') {
    // Even if debug-overrides is present, Android ignores it when android:debuggable="false"
    const debugOverrides = includeRawProxyCa
      ? [
          '  <debug-overrides>',
          '    <trust-anchors>',
          '      <certificates src="@raw/mcp_debug_ca" />',
          '    </trust-anchors>',
          '  </debug-overrides>'
        ].join('\n')
      : ''
    return ['<?xml version="1.0" encoding="utf-8"?>', '<network-security-config>', baseBlock, debugOverrides, '</network-security-config>'].filter(Boolean).join('\n')
  }

  if (variant === 'debug_user_ca') {
    return [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<network-security-config>',
      baseBlock,
      '  <debug-overrides>',
      '    <trust-anchors>',
      '      <certificates src="user" />',
      '    </trust-anchors>',
      '  </debug-overrides>',
      '</network-security-config>'
    ].join('\n')
  }

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<network-security-config>',
    baseBlock,
    '  <debug-overrides>',
    '    <trust-anchors>',
    '      <certificates src="@raw/mcp_debug_ca" />',
    '    </trust-anchors>',
    '  </debug-overrides>',
    '</network-security-config>'
  ].join('\n')
}

export function buildHttpInspectionFixture(options: BuildHttpFixtureOptions): { artifact: string; directory: string } {
  const source = path.dirname(fileURLToPath(import.meta.url))
  const directory = mkdtempSync(path.join(tmpdir(), `mcp-http-fixture-${options.platform}-`))
  const java = process.env.JAVA_HOME ?? (
    existsSync('/Applications/Android Studio.app/Contents/jbr/Contents/Home')
      ? '/Applications/Android Studio.app/Contents/jbr/Contents/Home'
      : undefined
  )
  const run = (cmd: string, args: string[]) => execFileSync(cmd, args, {
    cwd: directory,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...(java ? { JAVA_HOME: java } : {}) },
    stdio: 'pipe'
  })

  if (options.platform === 'ios') {
    const sdk = run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path']).trim()
    const artifact = path.join(directory, 'HttpInspection.app')
    mkdirSync(artifact)
    writeFileSync(
      path.join(artifact, 'Info.plist'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0"><dict>',
        '<key>CFBundleExecutable</key><string>HttpInspection</string>',
        `<key>CFBundleIdentifier</key><string>${httpInspectionAppId}</string>`,
        '<key>CFBundleName</key><string>HTTP Inspection Fixture</string>',
        '<key>CFBundlePackageType</key><string>APPL</string>',
        '<key>CFBundleVersion</key><string>1</string>',
        '<key>CFBundleShortVersionString</key><string>1.0</string>',
        '<key>LSRequiresIPhoneOS</key><true/>',
        '<key>MinimumOSVersion</key><string>18.0</string>',
        '<key>UILaunchScreen</key><dict/>',
        '</dict></plist>'
      ].join('')
    )
    run('xcrun', [
      '--sdk', 'iphonesimulator', 'clang',
      '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-ios18.0-simulator`,
      '-isysroot', sdk,
      '-fobjc-arc',
      '-framework', 'UIKit',
      '-framework', 'Foundation',
      '-framework', 'Security',
      path.join(source, 'main.m'),
      '-o', path.join(artifact, 'HttpInspection')
    ])
    run('codesign', ['--force', '--sign', '-', artifact])
    return { artifact, directory }
  }

  const sdk = process.env.ANDROID_HOME ?? path.join(process.env.HOME!, 'Library/Android/sdk')
  const tools = path.join(sdk, 'build-tools/36.0.0')
  const androidJar = path.join(sdk, 'platforms/android-36/android.jar')
  const jdk = (name: string) => (java ? path.join(java, 'bin', name) : name)

  mkdirSync(path.join(directory, 'classes'))
  mkdirSync(path.join(directory, 'res/raw'), { recursive: true })
  mkdirSync(path.join(directory, 'res/xml'), { recursive: true })

  writeFileSync(path.join(directory, 'res/raw/origin_root_ca.pem'), options.originCaPem)
  const includeRawProxyCa = Boolean(options.proxyCaPem) && (options.variant === 'debug_raw_ca' || options.variant === 'release_like')
  if (includeRawProxyCa && options.proxyCaPem) {
    writeFileSync(path.join(directory, 'res/raw/mcp_debug_ca.pem'), options.proxyCaPem)
  }
  writeFileSync(
    path.join(directory, 'res/xml/network_security_config.xml'),
    buildAndroidNetworkSecurityConfig(options.variant, includeRawProxyCa)
  )

  const debuggable = options.variant !== 'release_like'
  writeFileSync(
    path.join(directory, 'AndroidManifest.xml'),
    [
      `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${httpInspectionAppId}" android:versionCode="1" android:versionName="1.0">`,
      '<uses-sdk android:minSdkVersion="26" android:targetSdkVersion="36"/>',
      '<uses-permission android:name="android.permission.INTERNET"/>',
      `<application android:label="HTTP Inspection Fixture" android:debuggable="${debuggable}" android:networkSecurityConfig="@xml/network_security_config" android:theme="@android:style/Theme.Material.Light.NoActionBar">`,
      '<activity android:name=".MainActivity" android:exported="true" android:launchMode="singleTop">',
      '<intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter>',
      '</activity></application></manifest>'
    ].join('')
  )

  run(jdk('javac'), ['--release', '8', '-classpath', androidJar, '-d', 'classes', path.join(source, 'MainActivity.java')])
  run(jdk('jar'), ['cf', 'classes.jar', '-C', 'classes', '.'])
  run(path.join(tools, 'd8'), ['--lib', androidJar, '--output', directory, 'classes.jar'])
  run(path.join(tools, 'aapt2'), ['compile', '--dir', 'res', '-o', 'res.zip'])
  run(path.join(tools, 'aapt2'), ['link', '-I', androidJar, '--manifest', 'AndroidManifest.xml', '-R', 'res.zip', '-o', 'unsigned.apk'])
  run('zip', ['-q', 'unsigned.apk', 'classes.dex'])
  run(path.join(tools, 'zipalign'), ['-f', '4', 'unsigned.apk', 'aligned.apk'])
  run(jdk('keytool'), [
    '-genkeypair', '-keystore', 'fixture.jks', '-storepass', 'android', '-keypass', 'android',
    '-alias', 'fixture', '-dname', 'CN=HTTP Inspection Fixture', '-keyalg', 'RSA', '-validity', '365'
  ])
  const artifact = path.join(directory, `HttpInspection-${options.variant}.apk`)
  run(path.join(tools, 'apksigner'), ['sign', '--ks', 'fixture.jks', '--ks-pass', 'pass:android', '--out', artifact, 'aligned.apk'])
  return { artifact, directory }
}
