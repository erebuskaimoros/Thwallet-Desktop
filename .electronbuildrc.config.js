module.exports = {
  appId: 'io.thwallet.desktop',
  productName: 'Thwallet',
  copyright: 'Copyright © 2026 Thwallet Contributors (derived from ASGARDEX Desktop, MIT License)',

  files: [
    'resources/icon.png',
    'src/renderer/assets/svg/coin-*.svg',
    'build/main/**/*',
    'build/renderer/**/*',
    'build/preload/**/*',
    'node_modules/**/*',
    // Build tooling: electron-builder 26 collects peer dependencies too, so vite, rollup,
    // esbuild, lightningcss and typescript (pulled in by @vultisig/sdk's optional `dist/vite`
    // helper and type-only peers) would ship with the app, executables included. Nothing in
    // the main process loads them at runtime.
    '!**/node_modules/{vite,vite-plugin-node-polyfills,vite-plugin-wasm,rollup,@rollup,esbuild,@esbuild,lightningcss,lightningcss-*,typescript,jiti}{,/**/*}',
    'package.json'
  ],
  // Notarization disabled until a Thwallet-owned Apple Developer signing identity is configured.
  // Electron fuses: flipped in the packaged binary by electron-builder right before signing
  // (so before the afterSign notarize hook). Packaged builds only; `yarn dev` is unaffected.
  // A fuse that is not listed keeps Electron's default. Check a build with
  // `npx @electron/fuses read --app <packaged binary>`.
  electronFuses: {
    // Off: ELECTRON_RUN_AS_NODE would turn the wallet binary into a plain Node.js. Nothing forks
    // the app: no child_process / worker_threads / process.execPath use in src/main or in the
    // packaged main-process dependencies (@vultisig/sdk only reads the variable to pick a
    // native binding).
    runAsNode: false,
    // Off: NODE_OPTIONS / NODE_EXTRA_CA_CERTS are not read by the packaged app. Only the build
    // scripts set NODE_OPTIONS (package.json, CI), and that is Node running electron-vite.
    enableNodeOptionsEnvironmentVariable: false,
    // Off: no --inspect / SIGUSR1 debugger on the main process, which holds keystore and
    // Ledger/Vultisig signing. electron-debug is enabled in dev only (src/main/electron.ts).
    enableNodeCliInspectArguments: false,
    // On: load app code from resources/app.asar only (never an `app/` folder dropped next to
    // it). asar packing is on (the default) and native modules sit in app.asar.unpacked.
    onlyLoadAppFromAsar: true,
    // On: validate app.asar against the hash electron-builder embeds (Info.plist
    // ElectronAsarIntegrity on macOS, an INTEGRITY resource in the .exe on Windows). Electron
    // enforces it on macOS and Windows only; it does nothing on Linux, where the Flatpak build
    // rewrites app.asar (patch-desktop-filename). Never modify app.asar after packaging
    // (afterPack/afterSign hooks) and never set `disableAsarIntegrity`.
    enableEmbeddedAsarIntegrityValidation: true,
    // On (Electron's default, stated so nobody turns it off): the production renderer is a
    // file:// page (BASE_URL_PROD in src/main/electron.ts) and it fetch()es its bundled .wasm
    // over file://. Can only go off after moving the renderer to a custom protocol.
    grantFileProtocolExtraPrivileges: true
    // Left at Electron's default (off):
    // - enableCookieEncryption: one-way (cannot be turned off again without corrupting the
    //   cookie store), needs an OS keyring on Linux, and the app keeps nothing in cookies.
    // - loadBrowserProcessSpecificV8Snapshot: the app ships no custom V8 snapshot.
  },
  directories: {
    buildResources: 'resources',
    output: 'release'
  },
  mac: {
    artifactName: '${productName}-${version}-${os}-${env.OS_VERSION_SUFFIX}.${ext}',
    target: ['dmg'],
    category: 'public.app-category.finance',
    // Electron 45 needs macOS 13 (Ventura): Electron 38 dropped macOS 11, Electron 44 dropped
    // macOS 12. LSMinimumSystemVersion makes Finder refuse to open it on older macOS with a clear
    // message. Old installs are kept from being offered the update by `minimumSystemVersion` in
    // latest-mac.yml (Darwin form), added in .github/workflows/build-macos.yml.
    minimumSystemVersion: '13.0',
    hardenedRuntime: true,
    gatekeeperAssess: false,
    entitlements: 'resources/mac/entitlements.mac.plist',
    entitlementsInherit: 'resources/mac/entitlements.mac.plist',
    notarize: false // Explicitly disable built-in notarization (we use afterSign instead)
  },
  dmg: {
    contents: [
      {
        x: 130,
        y: 220
      },
      {
        x: 410,
        y: 220,
        type: 'link',
        path: '/Applications'
      }
    ]
  },
  win: {
    artifactName: '${productName}-${version}-${os}.${ext}',
    target: [
      {
        target: 'nsis',
        arch: ['x64']
      }
    ]
  },
  // Let electron-builder derive a fresh Windows NSIS uninstall GUID from appId (`io.thwallet.desktop`)
  // so Thwallet never collides with or overwrites an existing ASGARDEX installation.
  nsis: {},
  linux: {
    artifactName: '${productName}-${version}-${os}.${ext}',
    category: 'Finance',
    packageCategory: 'wallet',
    target: [
      {
        target: 'deb',
        arch: ['x64']
      },
      {
        target: 'AppImage',
        arch: ['x64']
      },
      {
        target: 'flatpak',
        arch: ['x64']
      }
    ],
    // electron-builder 26: `[Desktop Entry]` keys go under `desktop.entry`.
    desktop: {
      entry: {
        Comment: 'Thwallet',
        Icon: 'thwallet',
        Name: 'Thwallet',
        StartupNotify: 'true',
        Terminal: 'false',
        Type: 'Application',
        Categories: 'Finance'
      }
    }
  },
  flatpak: {
    // Reverse-DNS app id (matches appId). Used as the Flatpak ref.
    // `license` is a path to the license file, not an SPDX identifier.
    license: 'LICENSE',
    // Pin runtime/base to a current, supported freedesktop release.
    // org.electronjs.Electron2.BaseApp ships matching branches.
    runtimeVersion: '24.08',
    baseVersion: '24.08',
    finishArgs: [
      // Display: match Flatpak Electron sample / electron-builder defaults.
      // Electron 38+ runs natively on Wayland when a Wayland socket is present;
      // x11 stays granted so XWayland/X11 sessions keep working.
      '--socket=wayland',
      '--socket=x11',
      '--share=ipc',
      // GPU / OpenGL
      '--device=dri',
      // Audio
      '--socket=pulseaudio',
      // Network access (RPC, Midgard, etc.)
      '--share=network',
      // System notifications
      '--talk-name=org.freedesktop.Notifications',
      // Hardware wallet (Ledger) USB access via host udev/USB devices
      '--device=all',
      // Read-only access to the native Thwallet config dir only (never mount ASGARDEX host config).
      '--filesystem=~/.config/Thwallet:ro',
      // Vultisig SDK default store (native deb/AppImage). RO import only —
      // live Flatpak vaults go under app config (APP_DATA_DIR/vultisig).
      '--filesystem=~/.vultisig:ro'
    ]
  },
  // Publishing disabled until Thwallet-owned signed releases are configured.
  publish: null
}
