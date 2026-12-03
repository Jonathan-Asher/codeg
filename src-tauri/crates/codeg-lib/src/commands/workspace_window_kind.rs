//! Which workspace window a window label names — shared by every runtime
//! (Quick Ask and notifications route by it even where no window is built).
//! The desktop app's window bookkeeping lives in `workspace_windows`.

use serde::{Deserialize, Serialize};

/// Route a workspace window loads.
const WORKSPACE_ROUTE: &str = "workspace";

/// Label of the local workspace window.
pub const LOCAL_WORKSPACE_LABEL: &str = "main";

/// Label prefix of the remote workspace windows; the connection id follows,
/// and for an extra window of that connection, `-` and the window id.
pub const REMOTE_WORKSPACE_LABEL_PREFIX: &str = "remote-workspace-";

/// Label prefix of the local workspace's extra windows; the window id follows.
pub const LOCAL_EXTRA_LABEL_PREFIX: &str = "workspace-";

/// A workspace window, as the stored list names it.
///
/// Each server (the local backend, or one saved remote connection) has one
/// primary window — `main`, `remote-workspace-{id}` — whose tabs are the
/// server's own, synced with every client. Any number of extra windows can
/// show the same server, each with its own tabs (kept on this device by the
/// window itself): "Move tab to new window", a tab dragged out, Window › New
/// Window. An extra window is named by a number drawn when it is made and never
/// reused, so a new window cannot inherit a closed one's records.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkspaceWindow {
    /// `main`.
    Local,
    /// The window of one saved remote connection.
    Remote { connection_id: i32 },
    /// An extra window of the local workspace: `workspace-{window_id}`.
    LocalExtra { window_id: u32 },
    /// An extra window of a saved remote connection:
    /// `remote-workspace-{connection_id}-{window_id}`.
    RemoteExtra { connection_id: i32, window_id: u32 },
}

/// `raw` as a number, when it is spelled the way `to_string()` spells one:
/// `+3` and `03` parse, but no window of this app is called that.
fn canonical<T: std::str::FromStr + ToString>(raw: &str) -> Option<T> {
    let value: T = raw.parse().ok()?;
    (value.to_string() == raw).then_some(value)
}

impl WorkspaceWindow {
    /// The workspace window `label` names, if it names one.
    pub fn from_label(label: &str) -> Option<Self> {
        if label == LOCAL_WORKSPACE_LABEL {
            return Some(Self::Local);
        }
        if let Some(id) = label.strip_prefix(LOCAL_EXTRA_LABEL_PREFIX) {
            let window_id: u32 = canonical(id)?;
            return (window_id != 0).then_some(Self::LocalExtra { window_id });
        }
        let rest = label.strip_prefix(REMOTE_WORKSPACE_LABEL_PREFIX)?;
        match rest.split_once('-') {
            None => Some(Self::Remote {
                connection_id: canonical(rest)?,
            }),
            Some((connection, window)) => {
                let connection_id: i32 = canonical(connection)?;
                let window_id: u32 = canonical(window)?;
                (window_id != 0).then_some(Self::RemoteExtra {
                    connection_id,
                    window_id,
                })
            }
        }
    }

    pub fn label(self) -> String {
        match self {
            Self::Local => LOCAL_WORKSPACE_LABEL.to_string(),
            Self::Remote { connection_id } => {
                format!("{REMOTE_WORKSPACE_LABEL_PREFIX}{connection_id}")
            }
            Self::LocalExtra { window_id } => format!("{LOCAL_EXTRA_LABEL_PREFIX}{window_id}"),
            Self::RemoteExtra {
                connection_id,
                window_id,
            } => format!("{REMOTE_WORKSPACE_LABEL_PREFIX}{connection_id}-{window_id}"),
        }
    }

    /// The saved remote connection this window shows; `None` for the local
    /// workspace.
    pub fn connection_id(self) -> Option<i32> {
        match self {
            Self::Local | Self::LocalExtra { .. } => None,
            Self::Remote { connection_id } | Self::RemoteExtra { connection_id, .. } => {
                Some(connection_id)
            }
        }
    }

    /// The extra window's id; `None` for a primary window.
    pub fn window_id(self) -> Option<u32> {
        match self {
            Self::Local | Self::Remote { .. } => None,
            Self::LocalExtra { window_id } | Self::RemoteExtra { window_id, .. } => Some(window_id),
        }
    }

    /// An extra window of `connection_id`'s server (`None`: the local one).
    pub fn extra(connection_id: Option<i32>, window_id: u32) -> Self {
        match connection_id {
            None => Self::LocalExtra { window_id },
            Some(connection_id) => Self::RemoteExtra {
                connection_id,
                window_id,
            },
        }
    }

    /// Any workspace window but `main`.
    pub fn is_other_than_main(self) -> bool {
        self != Self::Local
    }

    /// The route the window loads, without the remote window instance id a
    /// remote one also carries.
    pub fn route(self) -> String {
        let base = WORKSPACE_ROUTE;
        match self {
            Self::Local => base.to_string(),
            Self::Remote { connection_id } => format!("{base}?remoteConnectionId={connection_id}"),
            Self::LocalExtra { window_id } => format!("{base}?{WINDOW_ID_PARAM}={window_id}"),
            Self::RemoteExtra {
                connection_id,
                window_id,
            } => format!("{base}?remoteConnectionId={connection_id}&{WINDOW_ID_PARAM}={window_id}"),
        }
    }
}

/// Query parameter that names an extra window. Mirrored by `WINDOW_ID_PARAM`
/// in `src/lib/workspace-window.ts`.
pub const WINDOW_ID_PARAM: &str = "win";

#[cfg(test)]
mod tests {
    use super::*;

    const LOCAL: WorkspaceWindow = WorkspaceWindow::Local;

    fn remote(connection_id: i32) -> WorkspaceWindow {
        WorkspaceWindow::Remote { connection_id }
    }

    #[test]
    fn extra_windows_have_labels_of_their_own() {
        let local = WorkspaceWindow::LocalExtra { window_id: 42 };
        let remote_extra = WorkspaceWindow::RemoteExtra {
            connection_id: 3,
            window_id: 7,
        };
        assert_eq!(local.label(), "workspace-42");
        assert_eq!(remote_extra.label(), "remote-workspace-3-7");
        for window in [LOCAL, remote(3), local, remote_extra] {
            assert_eq!(WorkspaceWindow::from_label(&window.label()), Some(window));
        }
        assert_eq!(
            WorkspaceWindow::from_label("remote-workspace-3"),
            Some(remote(3))
        );
        for other in [
            "workspace-",
            "workspace-0",
            "workspace-07",
            "workspace-x",
            "workspace-4294967296",
            "remote-workspace-3-",
            "remote-workspace-3-0",
            "remote-workspace-3-07",
            "remote-workspace--7",
            "remote-workspace-3-7-1",
            "workspace-panel-group",
        ] {
            assert_eq!(WorkspaceWindow::from_label(other), None, "{other}");
        }
    }

    #[test]
    fn a_window_knows_its_server_and_slot() {
        assert_eq!(LOCAL.connection_id(), None);
        assert_eq!(LOCAL.window_id(), None);
        assert_eq!(remote(3).connection_id(), Some(3));
        assert_eq!(remote(3).window_id(), None);
        let extra = WorkspaceWindow::extra(Some(3), 9);
        assert_eq!(
            extra,
            WorkspaceWindow::RemoteExtra {
                connection_id: 3,
                window_id: 9
            }
        );
        assert_eq!(extra.connection_id(), Some(3));
        assert_eq!(extra.window_id(), Some(9));
        assert_eq!(
            WorkspaceWindow::extra(None, 9),
            WorkspaceWindow::LocalExtra { window_id: 9 }
        );
        assert!(!LOCAL.is_other_than_main());
        assert!(remote(3).is_other_than_main());
        assert!(extra.is_other_than_main());
    }

    #[test]
    fn an_extra_window_loads_the_workspace_with_its_id() {
        assert_eq!(
            WorkspaceWindow::LocalExtra { window_id: 42 }.route(),
            "workspace?win=42"
        );
        assert_eq!(
            WorkspaceWindow::RemoteExtra {
                connection_id: 3,
                window_id: 42
            }
            .route(),
            "workspace?remoteConnectionId=3&win=42"
        );
    }

    #[test]
    fn extra_windows_are_stored_by_kind() {
        let window = WorkspaceWindow::RemoteExtra {
            connection_id: 3,
            window_id: 42,
        };
        let raw = serde_json::to_string(&window).unwrap();
        assert_eq!(
            raw,
            r#"{"kind":"remote_extra","connection_id":3,"window_id":42}"#
        );
        assert_eq!(
            serde_json::from_str::<WorkspaceWindow>(&raw).unwrap(),
            window
        );
        assert_eq!(
            serde_json::to_string(&WorkspaceWindow::LocalExtra { window_id: 5 }).unwrap(),
            r#"{"kind":"local_extra","window_id":5}"#
        );
    }
}
