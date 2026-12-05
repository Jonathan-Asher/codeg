//! What the user calls a workspace window, and its color — Window › Name
//! Window…, as browsers name their windows: "Projects A", "Projects B",
//! "Needs C". The page puts the name in the window title (so the Window menu,
//! ⌘` and Mission Control list it) and paints the color into the window's
//! chrome; the desktop app keeps both with the window in the remembered window
//! list (`workspace_windows`), so they come back with it.
//!
//! Pure: the rules for what is kept, shared by the command and the stored list.

use serde::{Deserialize, Serialize};

/// The colors a window can take: the tab groups' palette, in Chrome's order.
/// Mirrored by `MANUAL_GROUP_COLORS` in `src/lib/manual-tab-groups.ts`.
pub const WINDOW_COLORS: [&str; 9] = [
    "grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange",
];

/// Longest name kept, in characters (a tab group's name field allows the
/// same).
pub const WINDOW_NAME_MAX_CHARS: usize = 60;

/// A window's name and color. Both optional: a name alone retitles the window,
/// a color alone tints it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowAppearance {
    /// Empty: no name.
    #[serde(default)]
    pub name: String,
    /// One of [`WINDOW_COLORS`]; `None`: no color.
    #[serde(default)]
    pub color: Option<String>,
}

impl WindowAppearance {
    /// `name` and `color` as they are kept: the name on one line, without
    /// control characters, runs of white space folded to one space, trimmed,
    /// and cut to [`WINDOW_NAME_MAX_CHARS`]; the color only when it is one of
    /// [`WINDOW_COLORS`].
    pub fn normalized(name: &str, color: Option<&str>) -> Self {
        let mut folded = String::with_capacity(name.len());
        let mut pending_space = false;
        for ch in name.chars() {
            if ch.is_whitespace() || ch.is_control() {
                pending_space = !folded.is_empty();
                continue;
            }
            if pending_space {
                folded.push(' ');
                pending_space = false;
            }
            folded.push(ch);
        }
        let name: String = folded.chars().take(WINDOW_NAME_MAX_CHARS).collect();
        let name = name.trim_end().to_string();
        let color = color
            .map(str::trim)
            .and_then(|c| WINDOW_COLORS.iter().find(|known| **known == c))
            .map(|c| (*c).to_string());
        Self { name, color }
    }

    /// The same appearance, cleaned by [`Self::normalized`]: what a stored
    /// entry reads as, whatever an older or a hand-edited row holds.
    pub fn cleaned(&self) -> Self {
        Self::normalized(&self.name, self.color.as_deref())
    }

    /// Neither a name nor a color: the window looks as it did before it was
    /// named, and nothing is kept for it.
    pub fn is_empty(&self) -> bool {
        self.name.is_empty() && self.color.is_none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_kept_on_one_trimmed_line() {
        let a = WindowAppearance::normalized("  Projects\n\tA  ", None);
        assert_eq!(a.name, "Projects A");
        assert_eq!(a.color, None);
        assert_eq!(
            WindowAppearance::normalized("a\u{0}b\u{7}  c", None).name,
            "a b c"
        );
    }

    #[test]
    fn a_long_name_is_cut_by_characters_not_bytes() {
        let long = "א".repeat(80);
        let kept = WindowAppearance::normalized(&long, None).name;
        assert_eq!(kept.chars().count(), WINDOW_NAME_MAX_CHARS);
        // No trailing space left where the cut fell on one.
        let spaced = format!("{} tail", "x".repeat(WINDOW_NAME_MAX_CHARS - 1));
        let kept = WindowAppearance::normalized(&spaced, None).name;
        assert_eq!(kept, "x".repeat(WINDOW_NAME_MAX_CHARS - 1));
    }

    #[test]
    fn only_palette_colors_are_kept() {
        for color in WINDOW_COLORS {
            assert_eq!(
                WindowAppearance::normalized("", Some(color)).color.as_deref(),
                Some(color)
            );
        }
        assert_eq!(WindowAppearance::normalized("", Some(" blue ")).color.as_deref(), Some("blue"));
        for other in ["", "Blue", "#ff0000", "magenta"] {
            assert_eq!(WindowAppearance::normalized("", Some(other)).color, None, "{other}");
        }
    }

    #[test]
    fn nothing_set_is_empty() {
        assert!(WindowAppearance::normalized("   ", None).is_empty());
        assert!(WindowAppearance::normalized("", Some("teal")).is_empty());
        assert!(!WindowAppearance::normalized("A", None).is_empty());
        assert!(!WindowAppearance::normalized("", Some("red")).is_empty());
    }

    #[test]
    fn a_stored_entry_reads_cleaned_and_tolerates_missing_fields() {
        let read: WindowAppearance =
            serde_json::from_str(r#"{"name":"  B  ","color":"plaid","extra":1}"#).unwrap();
        assert_eq!(
            read.cleaned(),
            WindowAppearance {
                name: "B".into(),
                color: None
            }
        );
        let read: WindowAppearance = serde_json::from_str(r#"{"color":"green"}"#).unwrap();
        assert_eq!(read.cleaned().name, "");
        assert_eq!(read.cleaned().color.as_deref(), Some("green"));
    }
}
