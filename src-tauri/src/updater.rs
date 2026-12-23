use semver::Version;
use serde::Deserialize;
use tauri::{AppHandle, Runtime, plugin::TauriPlugin};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;

const GITHUB_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/TurboHacker1024/delima-client/releases/latest";
const GITHUB_RELEASES_PREFIX: &str = "https://github.com/TurboHacker1024/delima-client/releases/";
const COMPILED_UPDATER_PUBKEY: Option<&str> = option_env!("DELIMA_UPDATER_PUBKEY");

#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateInfo {
    pub current_version: String,
    pub available: bool,
    pub can_auto_install: bool,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub published_at: Option<String>,
    pub download_url: Option<String>,
    pub release_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    html_url: String,
    body: Option<String>,
    published_at: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

pub fn configured_pubkey() -> Option<&'static str> {
    COMPILED_UPDATER_PUBKEY
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

pub fn plugin<R: Runtime>() -> TauriPlugin<R, tauri_plugin_updater::Config> {
    let mut builder = tauri_plugin_updater::Builder::new();
    if let Some(pubkey) = configured_pubkey() {
        builder = builder.pubkey(pubkey);
    }
    builder.build()
}

fn parse_version(raw: &str) -> Option<Version> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    Version::parse(trimmed).ok()
}

fn is_newer_version(current: &str, candidate: &str) -> Option<Version> {
    let current_ver = parse_version(current)?;
    let candidate_ver = parse_version(candidate)?;
    (candidate_ver > current_ver).then_some(candidate_ver)
}

fn safe_github_release_url(url: &str) -> Option<String> {
    let parsed = tauri::Url::parse(url.trim()).ok()?;
    if parsed.scheme() != "https" || !parsed.as_str().starts_with(GITHUB_RELEASES_PREFIX) {
        return None;
    }
    Some(parsed.to_string())
}

fn select_windows_installer(assets: &[GithubAsset]) -> Option<String> {
    assets
        .iter()
        .find(|asset| {
            let lower = asset.name.to_ascii_lowercase();
            lower.ends_with("-setup.exe") || lower.ends_with(".exe")
        })
        .and_then(|asset| safe_github_release_url(&asset.browser_download_url))
}

fn select_linux_installer(assets: &[GithubAsset], arch: &str) -> Option<String> {
    let suffix = match arch {
        "x86_64" => "_amd64.deb",
        "aarch64" => "_arm64.deb",
        _ => return None,
    };
    assets
        .iter()
        .filter(|asset| asset.name.to_ascii_lowercase().ends_with(suffix))
        .find_map(|asset| safe_github_release_url(&asset.browser_download_url))
}

fn select_platform_installer(assets: &[GithubAsset]) -> Option<String> {
    if cfg!(target_os = "windows") {
        select_windows_installer(assets)
    } else if cfg!(target_os = "linux") {
        select_linux_installer(assets, std::env::consts::ARCH)
    } else {
        None
    }
}

#[tauri::command]
pub fn desktop_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
pub async fn desktop_update_check(app: AppHandle) -> Result<DesktopUpdateInfo, String> {
    let current_version = app.package_info().version.to_string();

    if cfg!(not(target_os = "linux")) && configured_pubkey().is_some() {
        let updater = app
            .updater()
            .map_err(|_| "Updates couldn’t be checked right now.".to_owned())?;
        if let Some(update) = updater
            .check()
            .await
            .map_err(|_| "Delima couldn’t reach GitHub to check for updates.".to_owned())?
        {
            return Ok(DesktopUpdateInfo {
                current_version,
                available: true,
                can_auto_install: true,
                version: Some(update.version),
                notes: update.body,
                published_at: update.date.map(|value| value.to_string()),
                download_url: Some(update.download_url.to_string()),
                release_url: None,
            });
        }
        return Ok(DesktopUpdateInfo {
            current_version,
            available: false,
            can_auto_install: true,
            version: None,
            notes: None,
            published_at: None,
            download_url: None,
            release_url: None,
        });
    }

    let client = reqwest::Client::builder()
        .user_agent(format!("Delima/{current_version}"))
        .build()
        .map_err(|_| "Updates couldn’t be checked right now.".to_owned())?;

    let response = client
        .get(GITHUB_LATEST_RELEASE_URL)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|_| "Delima couldn’t reach GitHub to check for updates.".to_owned())?;

    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(DesktopUpdateInfo {
            current_version,
            available: false,
            can_auto_install: false,
            version: None,
            notes: None,
            published_at: None,
            download_url: None,
            release_url: None,
        });
    }

    if !response.status().is_success() {
        return Err("GitHub didn’t return release information. Try again later.".to_owned());
    }

    let bytes = response
        .bytes()
        .await
        .map_err(|_| "Couldn’t read the GitHub release response.".to_owned())?;
    let release: GithubRelease = serde_json::from_slice(&bytes)
        .map_err(|_| "Couldn’t read the GitHub release response.".to_owned())?;

    if release.draft || release.prerelease {
        return Ok(DesktopUpdateInfo {
            current_version,
            available: false,
            can_auto_install: false,
            version: None,
            notes: None,
            published_at: None,
            download_url: None,
            release_url: None,
        });
    }

    let Some(newer) = is_newer_version(&current_version, &release.tag_name) else {
        return Ok(DesktopUpdateInfo {
            current_version,
            available: false,
            can_auto_install: false,
            version: None,
            notes: None,
            published_at: None,
            download_url: None,
            release_url: None,
        });
    };

    let release_url = safe_github_release_url(&release.html_url);
    let download_url = select_platform_installer(&release.assets).or_else(|| release_url.clone());

    Ok(DesktopUpdateInfo {
        current_version,
        available: true,
        can_auto_install: false,
        version: Some(newer.to_string()),
        notes: release.body,
        published_at: release.published_at,
        download_url,
        release_url,
    })
}

#[tauri::command]
pub async fn desktop_update_install(app: AppHandle) -> Result<(), String> {
    if cfg!(not(target_os = "linux")) && configured_pubkey().is_some() {
        let updater = app
            .updater()
            .map_err(|_| "Updates couldn’t be installed right now.".to_owned())?;
        let Some(update) = updater
            .check()
            .await
            .map_err(|_| "Delima couldn’t reach GitHub to download the update.".to_owned())?
        else {
            return Err("Delima is already up to date.".to_owned());
        };
        update
            .download_and_install(|_, _| {}, || {})
            .await
            .map_err(|_| "The update couldn’t be verified or installed.".to_owned())?;
        app.restart();
    }

    let info = desktop_update_check(app.clone()).await?;
    let Some(url) = info.download_url.or(info.release_url) else {
        return Err("No release download was found on GitHub.".to_owned());
    };
    let parsed = safe_github_release_url(&url)
        .ok_or_else(|| "Refusing to open an unexpected download address.".to_owned())?;
    app.opener()
        .open_url(parsed, None::<&str>)
        .map_err(|_| "Delima couldn’t open the GitHub download page.".to_owned())
}

#[cfg(test)]
mod tests {
    use super::{
        GithubAsset, is_newer_version, safe_github_release_url, select_linux_installer,
        select_windows_installer,
    };

    #[test]
    fn compares_release_tags_against_current_version() {
        assert_eq!(
            is_newer_version("0.1.0", "v0.2.0").map(|v| v.to_string()),
            Some("0.2.0".into())
        );
        assert_eq!(is_newer_version("0.2.0", "v0.2.0"), None);
        assert_eq!(is_newer_version("0.2.0", "v0.1.9"), None);
        assert_eq!(is_newer_version("0.1.0", "not-a-version"), None);
    }

    #[test]
    fn only_accepts_github_releases_for_this_repository() {
        assert!(
            safe_github_release_url(
                "https://github.com/TurboHacker1024/delima-client/releases/tag/v0.2.0"
            )
            .is_some()
        );
        assert!(safe_github_release_url("https://evil.example/Delima-setup.exe").is_none());
        assert!(
            safe_github_release_url(
                "http://github.com/TurboHacker1024/delima-client/releases/tag/v0.2.0"
            )
            .is_none()
        );
    }

    #[test]
    fn prefers_windows_setup_installer_asset() {
        let assets = vec![
            GithubAsset {
                name: "Delima_0.2.0_x64-setup.exe".into(),
                browser_download_url: "https://github.com/TurboHacker1024/delima-client/releases/download/v0.2.0/Delima_0.2.0_x64-setup.exe".into(),
            },
            GithubAsset {
                name: "notes.txt".into(),
                browser_download_url: "https://github.com/TurboHacker1024/delima-client/releases/download/v0.2.0/notes.txt".into(),
            },
        ];
        assert_eq!(
            select_windows_installer(&assets).as_deref(),
            Some(
                "https://github.com/TurboHacker1024/delima-client/releases/download/v0.2.0/Delima_0.2.0_x64-setup.exe"
            )
        );
    }

    #[test]
    fn selects_debian_package_for_the_current_architecture() {
        let assets = vec![
            GithubAsset { name: "Delima_0.2.1_x64-setup.exe".into(), browser_download_url: "https://github.com/TurboHacker1024/delima-client/releases/download/v0.2.1/windows.exe".into() },
            GithubAsset { name: "Delima_0.2.1_arm64.deb".into(), browser_download_url: "https://github.com/TurboHacker1024/delima-client/releases/download/v0.2.1/Delima_0.2.1_arm64.deb".into() },
            GithubAsset { name: "Delima_0.2.1_amd64.deb".into(), browser_download_url: "https://github.com/TurboHacker1024/delima-client/releases/download/v0.2.1/Delima_0.2.1_amd64.deb".into() },
        ];
        assert!(
            select_linux_installer(&assets, "x86_64")
                .unwrap()
                .ends_with("_amd64.deb")
        );
        assert!(
            select_linux_installer(&assets, "aarch64")
                .unwrap()
                .ends_with("_arm64.deb")
        );
        assert!(select_linux_installer(&assets, "unknown").is_none());
        assert!(select_linux_installer(&assets[..1], "x86_64").is_none());
    }
}
