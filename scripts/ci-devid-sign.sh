#!/bin/bash
# Re-sign a built codeg.app with Jonathan's Developer ID and rebuild the
# updater archive from it. Runs in the build job on the self-hosted Mac
# runner only (see .github/workflows/build-app.yml).
#
#   scripts/ci-devid-sign.sh <bundle/macos dir>
#
# Why: macOS privacy grants (Accessibility, Screen Recording, keychain
# "Always Allow") are tied to the app's designated requirement. An ad-hoc
# build's requirement is its cdhash, which changes with every build, so each
# update silently dropped the grants. Signed with a Developer ID, the
# requirement is `identifier "app.codeg"` + Apple Developer ID + team
# 3L92BZK46V: the same for every build, so grants survive updates.
#
# What it does:
#   1. signs every nested Mach-O (helpers in Contents/MacOS, any dylibs or
#      nested bundles such as Talk's whisper.framework), deepest first, then
#      the .app itself. No hardened runtime (it changes what the app may spawn
#      and load; only notarization needs it) and no timestamp (needs Apple's
#      server). Talk on the Mac's helper, codeg-talk, gets its own
#      entitlements (the microphone).
#   2. verifies the result and fails unless the designated requirement
#      names app.codeg and the team, and Talk on the Mac has what the
#      microphone needs: the usage string, the audio-input entitlement on the
#      app and on codeg-talk, and codeg-talk signed for the team.
#   3. rebuilds codeg.app.tar.gz from the signed bundle, the way tauri does
#      (a single top-level codeg.app/), and deletes tauri's stale .sig. The
#      caller re-signs the archive with the updater key.
#
# The identity never leaves the Mac. It lives in the runner's own keychain,
# ~/actions-runner/_signing/codeg-signing.keychain-db (password in ./pw next
# to it), which is on no user keychain search list. codesign builds the
# certificate chain from the search list only, so for the duration of this
# script a throwaway HOME carries a search list holding just that keychain;
# the user's own search list, default and login keychains are never read or
# changed. Setup and rotation: docs/fork-solution-plan.md, "Fork builds:
# Developer ID signing".
set -euo pipefail

MACOS_DIR=${1:?usage: ci-devid-sign.sh <bundle/macos dir>}
APP="$MACOS_DIR/codeg.app"
IDENTITY=${CODEG_SIGN_IDENTITY:-A4DFC81686CC4636EB1CCCF1E7829EF7346C21E8}
TEAM=${CODEG_SIGN_TEAM:-3L92BZK46V}
BUNDLE_ID=app.codeg
# Entitlements for the app itself (Apple Events for agents that script other
# apps). Nested helpers keep none.
ENTITLEMENTS=${CODEG_SIGN_ENTITLEMENTS:-$(cd "$(dirname "$0")/.." && pwd)/src-tauri/codeg.entitlements}
# Talk on the Mac's helper records the microphone: its own entitlements.
TALK_ENTITLEMENTS=${CODEG_SIGN_TALK_ENTITLEMENTS:-$(cd "$(dirname "$0")/.." && pwd)/src-tauri/codeg-talk.entitlements}

# The runner runs with an isolated HOME, so resolve the account's real home.
REAL_HOME=$(python3 -c 'import os, pwd; print(pwd.getpwuid(os.getuid()).pw_dir)')
SIGNING_DIR=${CODEG_SIGNING_DIR:-$REAL_HOME/actions-runner/_signing}
KEYCHAIN="$SIGNING_DIR/codeg-signing.keychain-db"
PASSWORD_FILE="$SIGNING_DIR/pw"

die() { echo "::error title=Developer ID signing::$*" >&2; exit 1; }

[ -d "$APP/Contents" ] || die "no app bundle at $APP"
[ -f "$ENTITLEMENTS" ] || die "entitlements file missing: $ENTITLEMENTS"
[ -f "$TALK_ENTITLEMENTS" ] || die "entitlements file missing: $TALK_ENTITLEMENTS"
[ -f "$KEYCHAIN" ] && [ -f "$PASSWORD_FILE" ] ||
  die "signing keychain missing ($KEYCHAIN); see docs/fork-solution-plan.md"

SIGN_HOME=$(mktemp -d)
cleanup() {
  HOME="$SIGN_HOME" security lock-keychain "$KEYCHAIN" 2>/dev/null || true
  rm -rf "$SIGN_HOME"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mkdir -p "$SIGN_HOME/Library/Preferences"
sec() { HOME="$SIGN_HOME" security "$@"; }
sec list-keychains -d user -s "$KEYCHAIN"
[ "$(sec list-keychains -d user | tr -d ' "')" = "$KEYCHAIN" ] ||
  die "could not scope the search list to the signing keychain"
sec unlock-keychain -p "$(cat "$PASSWORD_FILE")" "$KEYCHAIN"

sign() {
  HOME="$SIGN_HOME" codesign --force --sign "$IDENTITY" --keychain "$KEYCHAIN" \
    --timestamp=none --preserve-metadata=entitlements "$@"
}

main_exe=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist")

# Deepest first: nested code must be signed before whatever contains it.
by_depth() { awk -F/ '{ print NF "\t" $0 }' | sort -rn | cut -f2-; }
# A universal binary (whisper.framework's) also gets one "<path> (for
# architecture x86_64):" line per slice: those aren't files.
machos=$(find "$APP/Contents" -type f -print0 | xargs -0 file -F $'\t' |
  awk -F'\t' '$2 ~ /Mach-O/ && $1 !~ / \(for architecture [^)]*\)/ { print $1 }' | by_depth)
[ -n "$machos" ] || die "no Mach-O files found in $APP"

TALK="$APP/Contents/MacOS/codeg-talk"
while IFS= read -r f; do
  [ "$f" = "$APP/Contents/MacOS/$main_exe" ] && continue
  echo "signing $f"
  if [ "$f" = "$TALK" ]; then
    HOME="$SIGN_HOME" codesign --force --sign "$IDENTITY" --keychain "$KEYCHAIN" \
      --timestamp=none --identifier "$BUNDLE_ID.codeg-talk" --entitlements "$TALK_ENTITLEMENTS" "$f"
  else
    sign --identifier "$BUNDLE_ID.$(basename "$f")" "$f"
  fi
done <<< "$machos"

while IFS= read -r b; do
  echo "signing $b"
  sign "$b"
done < <(find "$APP/Contents" -depth -type d \
  \( -name '*.framework' -o -name '*.app' -o -name '*.xpc' -o -name '*.appex' -o -name '*.bundle' \) | by_depth)

echo "signing $APP (entitlements: ${ENTITLEMENTS##*/})"
HOME="$SIGN_HOME" codesign --force --sign "$IDENTITY" --keychain "$KEYCHAIN" \
  --timestamp=none --entitlements "$ENTITLEMENTS" "$APP"

codesign --verify --deep --strict --verbose=2 "$APP"
requirement=$(codesign -d -r- "$APP" 2>&1 | sed -n 's/^designated => //p')
echo "designated requirement: $requirement"
case "$requirement" in
  *cdhash*) die "designated requirement is a cdhash: $requirement" ;;
esac
[[ "$requirement" == *"identifier \"$BUNDLE_ID\""* && "$requirement" == *"\"$TEAM\""* ]] ||
  die "designated requirement lacks $BUNDLE_ID / team $TEAM: $requirement"

codesign -d --entitlements - "$APP" 2>/dev/null | grep -q 'com.apple.security.automation.apple-events' ||
  die "the app lost its Apple Events entitlement"
/usr/libexec/PlistBuddy -c 'Print :NSAppleEventsUsageDescription' "$APP/Contents/Info.plist" >/dev/null 2>&1 ||
  die "Info.plist has no NSAppleEventsUsageDescription (src-tauri/Info.plist not merged?)"

# Talk on the Mac: the microphone's usage string and entitlement, and the
# helper signed for the team with its own. An Intel build (or
# CODEG_SKIP_TALK_SIDECAR=1) ships prepare-sidecars' stub, which never records.
/usr/libexec/PlistBuddy -c 'Print :NSMicrophoneUsageDescription' "$APP/Contents/Info.plist" >/dev/null 2>&1 ||
  die "Info.plist has no NSMicrophoneUsageDescription (src-tauri/Info.plist not merged?)"
codesign -d --entitlements - "$APP" 2>/dev/null | grep 'com.apple.security.device.audio-input' >/dev/null ||
  die "the app lost its audio-input entitlement (Talk on the Mac's microphone)"
[ -s "$TALK" ] || die "codeg-talk is missing or empty (build.rs's placeholder: prepare-sidecars didn't run)"
codesign -d --entitlements - "$TALK" 2>/dev/null | grep 'com.apple.security.device.audio-input' >/dev/null ||
  die "codeg-talk lacks the audio-input entitlement"
talk_team=$(codesign -dv "$TALK" 2>&1 | sed -n 's/^TeamIdentifier=//p')
[ "$talk_team" = "$TEAM" ] || die "codeg-talk is signed for team '$talk_team', not $TEAM"
[ -d "$APP/Contents/Frameworks/whisper.framework" ] || die "whisper.framework is missing from Contents/Frameworks"
# (grep without -q: with pipefail, -q quitting early kills otool or strings
# with SIGPIPE and fails the pipeline.)
if otool -l "$TALK" | grep __info_plist >/dev/null; then
  strings -a "$TALK" | grep NSMicrophoneUsageDescription >/dev/null ||
    die "codeg-talk's embedded Info.plist has no NSMicrophoneUsageDescription"
  otool -L "$TALK" | grep '@rpath/whisper.framework/' >/dev/null || die "codeg-talk doesn't link whisper.framework"
  echo "Talk on the Mac: codeg-talk signed for $talk_team with the microphone entitlement"
elif [ "${CODEG_SKIP_TALK_SIDECAR:-}" = 1 ] || [ "$(uname -m)" != arm64 ]; then
  echo "Talk on the Mac: codeg-talk is the stub (no Talk on the Mac in this build)"
else
  die "codeg-talk is the stub on an Apple Silicon build (prepare-sidecars didn't build native/codeg-talk)"
fi

# Every Mach-O in the bundle carries the team.
while IFS= read -r f; do
  team=$(codesign -dv "$f" 2>&1 | sed -n 's/^TeamIdentifier=//p')
  [ "$team" = "$TEAM" ] || die "$f is signed for team '$team', not $TEAM"
  echo "team $team: ${f#"$APP/"}"
done <<< "$machos"

# Updater archive: same layout as tauri's (entries under codeg.app/), and
# no AppleDouble or xattr entries, which would land inside the bundle on
# extraction and break its seal. Local direct-install builds can set
# CODEG_SIGN_SKIP_TAR=1 to skip packing and re-unpacking the 116 MB archive.
if [ "${CODEG_SIGN_SKIP_TAR:-0}" = 1 ]; then
  echo "Developer ID signed: $APP (archive skipped: CODEG_SIGN_SKIP_TAR=1)"
  exit 0
fi

TARGZ="$MACOS_DIR/codeg.app.tar.gz"
rm -f "$TARGZ" "$TARGZ.sig"
COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs --no-acls --no-fflags \
  -czf "$TARGZ" -C "$MACOS_DIR" codeg.app
if tar -tzf "$TARGZ" | grep -v -e '^codeg\.app/' -e '^codeg\.app$' | grep -q .; then
  die "archive has entries outside codeg.app/"
fi
if tar -tzf "$TARGZ" | grep -q '/\._'; then
  die "archive has AppleDouble entries"
fi

# What an installed app will unpack must still verify.
check_dir=$(mktemp -d)
tar -xzf "$TARGZ" -C "$check_dir"
codesign --verify --deep --strict "$check_dir/codeg.app" ||
  { rm -rf "$check_dir"; die "the unpacked archive fails verification"; }
rm -rf "$check_dir"

echo "Developer ID signed: $APP"
echo "archive rebuilt: $TARGZ ($(du -h "$TARGZ" | cut -f1))"
