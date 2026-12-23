# Delima for Linux

Delima's Linux desktop app packages the existing interface with Tauri and WebKitGTK. It connects to your Matrix server directly and does not require a Node.js server or a browser tab. The GitHub workflow builds an x86-64 Debian package on Ubuntu 24.04; it is intended for Ubuntu 24.04 and compatible newer Debian-based systems with WebKitGTK 4.1. Older releases such as Ubuntu 22.04 are not supported by this package. Other distributions and ARM64 builds are not currently covered by the workflow.

## Install and run

Download the `.deb` file from the GitHub release and install it with the system package manager, for example:

```sh
sudo apt install ./Delima_<version>_amd64.deb
```

Open Delima from the applications menu. The desktop app has its own WebKit profile, so sign in and verify the new Matrix device or recover encrypted history as needed. Password sign-in uses the app; OAuth and SSO open your browser and return through a temporary loopback callback. Homeservers must allow browser requests from the Linux desktop origin `tauri://localhost` and support the relevant sign-in method.

The Linux tray menu provides **Open Delima**, **Hide to tray**, and **Quit Delima**. Tray visibility depends on the desktop environment: Ubuntu's AppIndicator support must be enabled. Closing the window quits the Linux app; use **Hide to tray** only when the tray icon is visible. On Windows, closing the window continues to hide it to the tray.

In **Settings → Updates**, the Linux app checks GitHub releases and opens the matching architecture's `.deb` download when available, or the release page otherwise. Install the downloaded package with your package manager. Signed Windows automatic updates remain unchanged; automatic installation is not provided for Debian packages.

## Build on Ubuntu

Install Node.js 22.13 or newer, Rust 1.92 or newer, and the [Tauri Linux prerequisites](https://v2.tauri.app/start/prerequisites/):

```sh
sudo apt update
sudo apt install build-essential curl wget file pkg-config libxdo-dev libwebkit2gtk-4.1-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf
npm ci
npm run desktop:build -- --bundles deb
```

The package appears under `src-tauri/target/release/bundle/deb/`. The Linux-specific Tauri configuration adds common GStreamer codecs for voice and video playback. Use `npm run desktop:dev` to run a development window.

## GitHub builds

The [Linux build workflow](../.github/workflows/linux-release.yml) runs checks and builds a `.deb` on pushes and pull requests to the configured branches. It also checks package contents, installs the package, and performs a headless startup smoke test. Publish a GitHub release with a version tag to attach the package to that release. A manual workflow run with an existing release tag builds and uploads that release; leave the tag blank to produce a temporary workflow artifact. A non-version tag also requires the release version input.

The workflow tests build, installation, and window startup. Test sign-in, notifications, tray integration, audio, and encrypted messaging on the target Linux desktop before relying on a release.
